import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { run } from '../host.mjs';
import { planTeamChatLaunch, teamRunStatePath } from '../lib/team-chat.mjs';

test('planTeamChatLaunch keeps cross-vendor team intact under plan fallback, backfills unavailable members, and guards non-git acceptEdits', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/agents') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        agents: [
          { id: 'codex', name: 'Codex', vendor: 'OpenAI', status: { availability: 'ready' }, permissionSupport: { enforced: ['default', 'acceptEdits', 'plan'] } },
          { id: 'deepseek-harness', name: 'DeepSeek Harness', vendor: 'DeepSeek', status: { availability: 'ready' }, permissionSupport: { enforced: ['default', 'acceptEdits'] } },
          { id: 'antigravity', name: 'Antigravity CLI', vendor: 'Google', status: { availability: 'ready' }, permissionSupport: { enforced: ['default', 'acceptEdits'] } },
          { id: 'claude', name: 'Claude Code', vendor: 'Anthropic', status: { availability: 'needs-setup' }, permissionSupport: { enforced: ['default', 'plan'] } },
          { id: 'gemini', name: 'Gemini CLI', vendor: 'Google', status: { availability: 'unknown' }, permissionSupport: { enforced: ['default'] } },
        ],
      }));
      return;
    }
    if (req.url === '/api/model-catalog') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ counts: {} }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const wsConfig = { workspaceUrl: `http://127.0.0.1:${server.address().port}`, workspaceToken: null };

  try {
    // 1. Default auto-select picks all 3 live ready cross-vendor agents
    const p1 = await planTeamChatLaunch({
      wsConfig,
      requestedMode: 'debate',
      requestedPermission: 'default',
      projectRoot: os.tmpdir(),
      checkGit: async () => false,
    });
    assert.deepEqual(p1.members, ['codex', 'deepseek-harness', 'antigravity']);
    assert.equal(p1.orchestration, 'debate');
    assert.equal(p1.permissionMode, 'default');
    assert.equal(p1.readOnlyGuard, false);

    // 2. Plan permission fallback keeps full team intact with readOnlyGuard instead of collapsing to 1 agent
    const p2 = await planTeamChatLaunch({
      wsConfig,
      requestedMode: 'debate',
      requestedPermission: 'plan',
      projectRoot: os.tmpdir(),
      checkGit: async () => false,
    });
    assert.deepEqual(p2.members, ['codex', 'deepseek-harness', 'antigravity']);
    assert.equal(p2.permissionMode, 'default');
    assert.equal(p2.readOnlyGuard, true);
    assert.ok(p2.notes.some(n => n.includes('default')));

    // 3. Unavailable requested agents (claude/gemini) are transparently backfilled with live ready agents
    const p3 = await planTeamChatLaunch({
      wsConfig,
      requestedAgents: ['codex', 'claude', 'gemini'],
      requestedMode: 'relay',
      requestedPermission: 'default',
      projectRoot: os.tmpdir(),
      checkGit: async () => false,
    });
    assert.equal(p3.members.includes('codex'), true);
    assert.equal(p3.members.includes('claude'), false);
    assert.equal(p3.members.includes('gemini'), false);
    assert.ok(p3.members.length >= 2);
    assert.ok(p3.notes.some(n => n.includes('跳过未就绪成员')));

    // 4. Non-git acceptEdits parallel mode downgrades safely to relay
    const p4 = await planTeamChatLaunch({
      wsConfig,
      requestedMode: 'supervisor',
      requestedPermission: 'acceptEdits',
      projectRoot: os.tmpdir(),
      checkGit: async () => false,
    });
    assert.equal(p4.orchestration, 'relay');
    assert.ok(p4.notes.some(n => n.includes('Git')));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('team-chat end-to-end: detached runner drives multi-round debate, auto-denies write permission, supports poll/send/list/stop without token leakage', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'rho-clab-teamchat-'));
  const clabDir = path.join(temp, 'Clab');
  const projectRoot = path.join(temp, 'project');
  await mkdir(clabDir, { recursive: true });
  await mkdir(projectRoot, { recursive: true });

  const prevAppData = process.env.APPDATA;
  const prevClabDir = process.env.CLAB_DATA_DIR;
  process.env.APPDATA = temp;
  process.env.CLAB_DATA_DIR = clabDir;

  const secretToken = 'team_chat_secret_token_never_leak_9876543210';
  const receivedGroupReqs = [];
  const receivedPermResponses = [];
  const receivedAdjusts = [];
  const stoppedRuns = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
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
          { id: 'codex', name: 'Codex', vendor: 'OpenAI', status: { availability: 'ready' }, permissionSupport: { enforced: ['default', 'plan'] } },
          { id: 'deepseek-harness', name: 'DeepSeek Harness', vendor: 'DeepSeek', status: { availability: 'ready' }, permissionSupport: { enforced: ['default'] } },
          { id: 'antigravity', name: 'Antigravity CLI', vendor: 'Google', status: { availability: 'ready' }, permissionSupport: { enforced: ['default'] } },
        ],
      }));
      return;
    }
    if (url.pathname === '/api/model-catalog') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ counts: {} }));
      return;
    }
    if (url.pathname === '/api/permission-response' && req.method === 'POST') {
      receivedPermResponses.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname.startsWith('/api/runs/') && url.pathname.endsWith('/stop')) {
      stoppedRuns.push(url.pathname);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === '/api/blackboard') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        sessionId: 'clab-team-sess-1',
        state: { version: 2, summary: 'Consensus: interpretable baseline + calibrated ensemble validation.' },
        events: [],
      }));
      return;
    }
    if (url.pathname === '/api/sessions/clab-team-sess-1') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        session: {
          id: 'clab-team-sess-1',
          title: 'Mock Debate Team',
          kind: 'group',
          orchestration: 'debate',
        },
        messages: [
          { id: 'm1', role: 'assistant', author_agent_id: 'codex', model: 'gpt-5.4', content: 'Round 1: Prefer interpretable GLM baseline.' },
          { id: 'm2', role: 'assistant', author_agent_id: 'deepseek-harness', model: 'deepseek-r1', content: 'Round 1 rebuttal to Codex: GBM catches nonlinearities.' },
        ],
      }));
      return;
    }
    if (url.pathname === '/api/group-chat/adjust' && req.method === 'POST') {
      receivedAdjusts.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === '/api/group-chat/recovery') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ticket: 'rec-ticket-1', issue: null, pendingCount: 1 }));
      return;
    }
    if (url.pathname === '/api/agent-messages/timeline') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ events: [{ id: 'ev-1', from: 'codex', to: 'deepseek-harness', kind: 'question' }] }));
      return;
    }
    if (url.pathname === '/api/sessions/clab-team-sess-1/task-highlights') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ highlights: [{ id: 'h1', summary: 'Agreed on nested CV.' }] }));
      return;
    }
    if (url.pathname === '/api/run-checkpoints') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ checkpoints: [{ id: 'cp-1', label: 'Round 1' }] }));
      return;
    }
    if (url.pathname === '/api/group-chat' && req.method === 'POST') {
      receivedGroupReqs.push(body);
      const isFollowup = Boolean(body.sessionId && !body.teamRecovery);
      const isRecovery = Boolean(body.teamRecovery);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const write = ev => res.write(`data: ${JSON.stringify(ev)}\n\n`);
      write({ type: 'group_stage', stage: 'checking' });
      write({ type: 'group_init', sessionId: body.sessionId || 'clab-team-sess-1', roundId: 'round-0241-1', orchestration: body.orchestration || 'discussion', members: body.agentIds || ['codex', 'deepseek-harness'] });
      write({ type: 'group_guidance', roundId: 'round-0241-1' });
      write({ type: 'group_progress', roundId: 'round-0241-1', taskId: 'step-1', agentId: 'codex', name: 'Codex', mode: body.orchestration || 'discussion', status: 'running', canSteer: true });
      write({ type: 'group_note', text: isRecovery ? '已恢复中断轮次' : isFollowup ? '收到团队追问，继续互评' : '多轮讨论第 1 轮开始' });
      write({ type: 'run_start', runId: isFollowup ? 'f-r1' : isRecovery ? 'rec-r1' : 'r1', sessionId: 'clab-team-sess-1', agentId: 'codex', modelEffective: 'gpt-5.4', phase: 'debate', round: 1 });
      write({ type: 'permission_request', requestId: 'perm-write-1', toolName: 'Write', input: { path: 'evil.txt' } });
      write({ type: 'block_open', runId: isFollowup ? 'f-r1' : 'r1', block: { id: 'b1', type: 'text', text: isFollowup ? 'Codex follow-up: agree with hybrid.' : 'Codex R1: Interpretable baseline first.' } });
      write({ type: 'turn_done', runId: isFollowup ? 'f-r1' : 'r1', agentId: 'codex' });
      write({ type: 'run_start', runId: isFollowup ? 'f-r2' : 'r2', sessionId: 'clab-team-sess-1', agentId: 'deepseek-harness', modelEffective: 'deepseek-r1' });
      write({ type: 'block_open', runId: isFollowup ? 'f-r2' : 'r2', block: { id: 'b2', type: 'text', text: '' } });
      write({ type: 'block_delta', runId: isFollowup ? 'f-r2' : 'r2', blockId: 'b2', channel: 'text', delta: isFollowup ? 'DeepSeek follow-up: validate via nested CV.' : 'DeepSeek R1: Rebutting Codex — check nonlinear interactions.' });
      write({ type: 'turn_done', runId: isFollowup ? 'f-r2' : 'r2', agentId: 'deepseek-harness' });
      if (!isFollowup) {
        write({ type: 'run_start', runId: 'r3', sessionId: 'clab-team-sess-1', agentId: 'codex', modelEffective: 'gpt-5.4' });
        write({ type: 'block_open', runId: 'r3', block: { id: 'b3', type: 'text', text: 'Codex R2: Accepting DeepSeek nonlinear check as sensitivity analysis.' } });
        write({ type: 'turn_done', runId: 'r3', agentId: 'codex' });
      }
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

  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    if (prevAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prevAppData;
    if (prevClabDir === undefined) delete process.env.CLAB_DATA_DIR;
    else process.env.CLAB_DATA_DIR = prevClabDir;
    await rm(temp, { recursive: true, force: true });
  });

  await writeFile(
    path.join(clabDir, 'harness-token.json'),
    JSON.stringify({ token: secretToken, pid: process.pid, port: wsPort, startedAt: new Date().toISOString() }),
    'utf8',
  );

  // 1. Start multi-agent debate
  const started = await run(
    'team-chat',
    { action: 'start', mode: 'debate', prompt: 'Debate interpretable vs ensemble models', waitMs: 4000 },
    { check: false, projectRoot },
  );
  assert.equal(started.status, 'completed');
  assert.equal(started.sessionId, 'clab-team-sess-1');
  assert.equal(started.orchestration, 'debate');
  assert.equal(started.turns.length, 3);
  assert.equal(started.turns[2].round, 2);
  assert.match(started.transcript, /Codex R1/);
  assert.match(started.transcript, /Rebutting Codex/);
  assert.match(started.transcript, /Codex R2/);
  assert.equal(started.blackboard?.version, 2);
  assert.equal(JSON.stringify(started).includes(secretToken), false);

  // Verify mutating Write tool permission was auto-denied cleanly and state file never leaks secretToken
  assert.equal(receivedPermResponses.length, 1);
  assert.equal(receivedPermResponses[0].behavior, 'deny');
  const rawStateFile = await readFile(teamRunStatePath(started.teamRunId), 'utf8');
  assert.equal(rawStateFile.includes(secretToken), false);

  // 2. Poll completed run (includes Clab 0.2.4.1 timeline, highlights, roundId, progress, recovery)
  const polled = await run('team-chat', { action: 'poll', teamRunId: started.teamRunId, waitMs: 1000 }, { check: false, projectRoot });
  assert.equal(polled.status, 'completed');
  assert.equal(polled.turns.length, 3);
  assert.equal(polled.roundId, 'round-0241-1');
  assert.equal(polled.turns[0].phase, 'debate');
  assert.equal(polled.progress.length, 1);
  assert.equal(polled.timeline?.events?.length, 1);
  assert.equal(polled.highlights?.highlights?.length, 1);
  assert.equal(polled.blackboard?.version, 2);

  // 2b. Steer mid-flight (POST /api/group-chat/adjust) & recovery check/resume (0.2.4.1)
  const steered = await run(
    'team-chat',
    { action: 'steer', teamRunId: started.teamRunId, prompt: '补充校准曲线评估' },
    { check: false, projectRoot },
  );
  assert.equal(steered.accepted, true);
  assert.equal(receivedAdjusts.length, 1);
  assert.equal(receivedAdjusts[0].roundId, 'round-0241-1');
  assert.equal(receivedAdjusts[0].action, 'steer');

  const recPreview = await run(
    'team-chat',
    { action: 'recovery', sessionId: started.sessionId, confirm: false },
    { check: false, projectRoot },
  );
  assert.equal(recPreview.recoverable, true);
  assert.equal(recPreview.recovery.ticket, 'rec-ticket-1');

  const recResumed = await run(
    'team-chat',
    { action: 'recovery', sessionId: started.sessionId, confirm: true, waitMs: 3000 },
    { check: false, projectRoot },
  );
  assert.equal(recResumed.status, 'completed');
  assert.equal(receivedGroupReqs.some(r => r.teamRecovery?.ticket === 'rec-ticket-1' && r.teamRecovery?.confirm === true), true);

  // 3. Send follow-up into same team sessionId
  const followup = await run(
    'team-chat',
    { action: 'send', sessionId: started.sessionId, prompt: 'Summarize consensus in 1 line', waitMs: 4000 },
    { check: false, projectRoot },
  );
  assert.equal(followup.status, 'completed');
  assert.equal(followup.sessionId, 'clab-team-sess-1');
  assert.equal(receivedGroupReqs[1].sessionId, 'clab-team-sess-1');
  assert.match(followup.transcript, /DeepSeek follow-up/);

  // 4. List runs returns start + recovery + followup runs
  const listed = await run('team-chat', { action: 'list', limit: 10 }, { check: false, projectRoot });
  assert.equal(listed.teams.length, 3);

  // 5. Stop marks run stopped cleanly
  const stopped = await run('team-chat', { action: 'stop', teamRunId: followup.teamRunId }, { check: false, projectRoot });
  assert.equal(stopped.stopped, true);
});
