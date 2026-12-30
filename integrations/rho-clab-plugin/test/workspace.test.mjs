import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { configPath, run } from '../host.mjs';
import { isolateConfig } from './fixture-env.mjs';

test('workspace API bridge authenticates via local harness-token.json without exposing it and powers roster, knowledge, sessions, blackboard, and detached deep research', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'rho-clab-ws-'));
  isolateConfig(t, temp);

  const clabDir = path.join(temp, 'Clab');
  const harnessToken = 'harness_live_token_abcdef0123456789';
  const a2aToken = 'a2a_live_token_abcdef0123456789';
  const projectRoot = path.join(temp, 'my-rho-project');
  await mkdir(clabDir, { recursive: true });
  await mkdir(projectRoot, { recursive: true });
  await writeFile(
    path.join(clabDir, 'harness-token.json'),
    JSON.stringify({ token: harnessToken, pid: 9999, startedAt: '2026-12-29T00:00:00Z' }),
    'utf8',
  );

  let researchState = {
    active: true,
    paused: false,
    task: { id: 'msg-1', goal: 'Compare meta-analysis models', status: 'running', lanes: [{ id: 'lane-1', status: 'working' }] },
  };
  let receivedGroupBody = null;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.headers['x-clab-token'] !== harnessToken) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

    if (url.pathname === '/api/runs/active') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ runs: [{ runId: 'r1', sessionId: 'sess-proj' }], researchSessionIds: ['sess-research'] }));
      return;
    }
    if (url.pathname === '/api/a2a/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ config: { allowAgents: ['codex', 'claude'] }, status: { enabled: true, running: true, endpoint: 'http://127.0.0.1:43110/a2a', node: 'local-pc' } }));
      return;
    }
    if (url.pathname === '/api/agents') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          agents: [
            { id: 'codex', name: 'Codex', vendor: 'OpenAI', kind: 'sdk', capabilities: ['chat', 'code'], status: { availability: 'ready' } },
            { id: 'claude', name: 'Claude Code', vendor: 'Anthropic', kind: 'sdk', capabilities: ['chat', 'code'], status: { availability: 'ready' } },
            { id: 'gemini', name: 'Gemini CLI', vendor: 'Google', kind: 'cli', capabilities: ['chat'], status: { availability: 'needs-auth' } },
          ],
        }),
      );
      return;
    }
    if (url.pathname === '/api/model-catalog') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ counts: { codex: 6, claude: 4, gemini: 3 }, workbuddyCount: 12 }));
      return;
    }
    if (url.pathname === '/api/sessions' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          sessions: [
            { id: 'sess-proj', title: 'Project review group', kind: 'group', agent_ids: '["codex","claude"]', orchestration: 'blind-review', cwd: projectRoot, message_count: 5, updated_at: '2026-12-29T01:00:00Z' },
            { id: 'sess-other', title: 'Other folder', kind: 'direct', agent_id: 'codex', cwd: path.join(temp, 'other'), message_count: 2 },
          ],
        }),
      );
      return;
    }
    if (url.pathname === '/api/sessions/sess-proj') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          session: { id: 'sess-proj', title: 'Project review group', kind: 'group', orchestration: 'blind-review', cwd: projectRoot },
          messages: [{ id: 'm1', role: 'assistant', author_agent_id: 'claude', content: 'Verified table 2.' }],
          dangling: null,
        }),
      );
      return;
    }
    if (url.pathname === '/api/blackboard') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ state: { decisions: ['Use REML'], questions: ['Check sensitivity'], notes: [] }, versions: [{ version: 1 }] }));
      return;
    }
    if (url.pathname === '/api/knowledge/query') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          query: body.query,
          scope: body.scope,
          revision: 12,
          counts: { paper: 1, session: 0, memory: 1, total: 2 },
          hits: [{ source: 'paper', id: 'sp-1', title: 'Shrub invasion meta-analysis', text: 'Diversity declined by 18%.', citation: 'Smith (2024)', score: 0.94, metadata: { doi: '10.1000/test' } }],
        }),
      );
      return;
    }
    if (url.pathname === '/api/knowledge/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ revision: 12, papers: 48, spans: 620 }));
      return;
    }
    if (url.pathname === '/api/knowledge/revisions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ revisions: [{ revision: 12, createdAt: '2026-12-28T00:00:00Z' }] }));
      return;
    }
    if (url.pathname === '/api/attention') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [{ sessionId: 'sess-research', title: 'Approve scope' }] }));
      return;
    }
    if (url.pathname === '/api/group-chat' && req.method === 'POST') {
      receivedGroupBody = body;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ type: 'group_init', sessionId: 'sess-research', orchestration: 'research', members: body.agentIds, userMessageId: 'u-1' })}\n\n`);
      // Keep stream open slightly to verify plugin detaches cleanly upon group_init
      setTimeout(() => { if (!res.writableEnded) res.end(); }, 5000).unref?.();
      return;
    }
    if (url.pathname === '/api/research/sess-research' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(researchState));
      return;
    }
    if (url.pathname === '/api/research/sess-research/stop' && req.method === 'POST') {
      researchState = { ...researchState, active: false, paused: true };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(researchState));
      return;
    }
    if (url.pathname === '/api/research/sess-research/resume' && req.method === 'POST') {
      researchState = { ...researchState, active: true, paused: false };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(researchState));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  let serverClosed = false;
  const closeServer = () => {
    if (serverClosed) return Promise.resolve();
    serverClosed = true;
    return new Promise(resolve => server.close(() => resolve()));
  };
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    await closeServer();
    await rm(temp, { recursive: true, force: true });
  });

  const wsPort = server.address().port;
  await mkdir(path.dirname(configPath()), { recursive: true });
  await writeFile(
    configPath(),
    JSON.stringify({
      baseUrl: 'http://127.0.0.1:43110',
      agentId: 'codex',
      defaultAgents: ['codex', 'claude'],
      token: a2aToken,
      workspaceUrl: `http://127.0.0.1:${wsPort}`,
      clabDataDir: clabDir,
    }),
    'utf8',
  );

  // 1. live agent roster
  const roster = await run('list-agents', {}, { check: false });
  assert.equal(roster.liveRoster, true);
  assert.equal(roster.readyCount, 2);
  assert.equal(roster.agents[0].modelCount, 6);

  // 2. structured knowledge query via workspace API
  const kb = await run('knowledge-query', { query: 'shrub invasion', scope: 'all' }, { check: false });
  assert.equal(kb.transport, 'workspace-api');
  assert.equal(kb.revision, 12);
  assert.equal(kb.hits.length, 1);

  // 3. sessions filtered to current Rho project + session detail with blackboard
  const sessions = await run('workspace-inspect', { kind: 'sessions', projectOnly: true }, { check: false, projectRoot });
  assert.equal(sessions.sessions.length, 1);
  assert.equal(sessions.sessions[0].id, 'sess-proj');
  assert.equal(sessions.sessions[0].matchesProject, true);

  const detail = await run('workspace-inspect', { kind: 'session', sessionId: 'sess-proj' }, { check: false, projectRoot });
  assert.equal(detail.messages[0].content, 'Verified table 2.');
  assert.deepEqual(detail.blackboard.decisions, ['Use REML']);

  const bb = await run('workspace-inspect', { kind: 'blackboard', sessionId: 'sess-proj', withHistory: true }, { check: false });
  assert.equal(bb.versions.length, 1);

  const kbStat = await run('workspace-inspect', { kind: 'knowledge-status' }, { check: false });
  assert.equal(kbStat.papers, 48);

  const att = await run('workspace-inspect', { kind: 'attention' }, { check: false });
  assert.equal(att.items.length, 1);

  // 4. detached deep research start / status / stop / resume
  const started = await run(
    'deep-research',
    { action: 'start', prompt: 'Compare meta-analysis models', agents: ['codex', 'claude'] },
    { check: false, projectRoot },
  );
  assert.equal(started.started, true);
  assert.equal(started.sessionId, 'sess-research');
  assert.equal(receivedGroupBody.orchestration, 'research');
  assert.equal(receivedGroupBody.permissionMode, 'plan');
  assert.equal(JSON.stringify(started).includes(harnessToken), false);

  const rStat = await run('workspace-inspect', { kind: 'research', sessionId: 'sess-research' }, { check: false });
  assert.equal(rStat.research.active, true);

  const stopped = await run('deep-research', { action: 'stop', sessionId: 'sess-research' }, { check: false });
  assert.equal(stopped.research.paused, true);

  const resumed = await run('deep-research', { action: 'resume', sessionId: 'sess-research' }, { check: false });
  assert.equal(resumed.research.active, true);

  // 5. graceful fallback when workspace server goes down
  await closeServer();
  const fallbackRoster = await run('list-agents', {}, { check: false });
  assert.equal(fallbackRoster.liveRoster, false);
  assert.ok(fallbackRoster.workspaceError);
  assert.ok(fallbackRoster.agents.length >= 15);
});
