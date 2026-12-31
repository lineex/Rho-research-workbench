import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { discoverLocalAcpAgents, runLocalAcpTurn } from '../lib/local-acp.mjs';
import {
  appendSteerDirective,
  listStandaloneSessions,
  mutateStandaloneBlackboard,
  readStandaloneSession,
  runStandaloneTeam,
} from '../lib/standalone-orchestrator.mjs';
import { planTeamChatLaunch } from '../lib/team-chat.mjs';
import { executeClabPrompt } from '../lib/acp-bridge.mjs';
import { executeStandaloneResearchPipeline, writeStandaloneResearch } from '../lib/standalone-research.mjs';
import { run } from '../host.mjs';

const MOCK_ACP_AGENT_SCRIPT = `
import readline from 'node:readline';
const name = process.argv[2] || 'mock-agent';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let permWaiter = null;
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method && permWaiter) {
    const fn = permWaiter; permWaiter = null; fn(msg.result); return;
  }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name, version: '1.0.0' } } });
  } else if (msg.method === 'session/new') {
    send({
      id: msg.id,
      result: {
        sessionId: 'sess-' + name,
        configOptions: [
          { id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
          { id: 'model', category: 'model', type: 'select', currentValue: name + '-v1', options: [{ value: name + '-v1', name: name + '-v1' }] },
        ],
      },
    });
  } else if (msg.method === 'session/set_config_option') {
    send({ id: msg.id, result: { configOptions: [] } });
  } else if (msg.method === 'session/prompt') {
    const text = msg.params?.prompt?.[0]?.text || '';
    // Ask write permission first to verify unattended auto-deny works cleanly
    permWaiter = res => {
      const denied = res?.outcome?.optionId === 'reject_once' || res?.outcome?.outcome === 'cancelled';
      send({ method: 'session/update', params: { sessionId: 'sess-' + name, update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '[' + name + ' deniedWrite=' + denied + '] ' } } } });
      const sawSteer = text.includes('STEER_CHECK') ? ' SAW_STEER' : '';
      const sawPeer = text.includes('mock-alpha') && name === 'mock-beta' ? ' SAW_ALPHA' : '';
      send({ method: 'session/update', params: { sessionId: 'sess-' + name, update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Answer from ' + name + sawSteer + sawPeer } } } });
      send({ method: 'session/update', params: { sessionId: 'sess-' + name, update: { sessionUpdate: 'usage_update', used: 120 } } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
    };
    send({
      id: 'p-1',
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-' + name,
        toolCall: { toolCallId: 'tc-1', title: 'Write', kind: 'edit' },
        options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow' }, { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' }],
      },
    });
  } else if (msg.method === 'session/close') {
    send({ id: msg.id, result: {} });
  }
});
`;

test('discoverLocalAcpAgents parses Rho agent-settings.json and never recruits acp:clab itself', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rho-standalone-disc-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const fakeBin = path.join(dir, 'fake-agent.mjs');
  await writeFile(fakeBin, 'console.log("hi");\n', 'utf8');
  const settingsFile = path.join(dir, 'agent-settings.json');
  await writeFile(settingsFile, JSON.stringify({
    added: [
      { backend: 'acp:clab', name: 'Clab', command: { file: fakeBin, args: [] } },
      { backend: 'acp:antigravity-acp-server', name: 'Antigravity', command: { file: fakeBin, args: ['acp'] } },
      { backend: 'acp:dsh', name: 'DeepSeek Harness', command: { file: fakeBin, args: ['acp'] } },
    ],
    choices: { 'acp:dsh': { model: 'DeepSeek-V4-Pro' } },
    offered: {},
  }), 'utf8');

  const res = await discoverLocalAcpAgents({ settingsFile, onlySettings: true, env: { PATH: '' } });
  const ids = res.agents.map(a => a.id);
  assert.equal(ids.includes('clab'), false);
  assert.equal(ids.includes('antigravity'), true);
  assert.equal(ids.includes('deepseek-harness'), true);
  assert.equal(res.agents.find(a => a.id === 'deepseek-harness')?.defaultModel, 'DeepSeek-V4-Pro');
});

test('runLocalAcpTurn speaks full ACP v1 stdio handshake, streams text, and auto-denies mutating writes', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rho-standalone-acp-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const agentFile = path.join(dir, 'mock-acp.mjs');
  await writeFile(agentFile, MOCK_ACP_AGENT_SCRIPT, 'utf8');

  const chunks = [];
  const res = await runLocalAcpTurn({
    agent: {
      id: 'codex',
      name: 'Codex',
      vendor: 'OpenAI',
      command: { file: process.execPath, args: [agentFile, 'mock-alpha'] },
      choices: {},
    },
    cwd: dir,
    prompt: 'Analyze dataset',
    permissionMode: 'plan',
    onTextDelta: d => chunks.push(d),
  });
  assert.equal(res.stopReason, 'end_turn');
  assert.match(res.text, /deniedWrite=true/);
  assert.match(res.text, /Answer from mock-alpha/);
  assert.equal(chunks.join('').trim(), res.text);
  assert.equal(res.tokens, 120);
});

test('runStandaloneTeam executes discussion with peer responses, mid-flight steering, persistent blackboard, and offline team-chat/acp-bridge', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rho-standalone-team-'));
  const prevAppData = process.env.APPDATA;
  const prevClabDir = process.env.CLAB_DATA_DIR;
  const prevSettings = process.env.RHO_AGENT_SETTINGS;
  const prevOnlySettings = process.env.RHO_LOCAL_ACP_ONLY_SETTINGS;
  process.env.APPDATA = dir;
  process.env.CLAB_DATA_DIR = path.join(dir, 'NoClabHere');
  process.env.RHO_LOCAL_ACP_ONLY_SETTINGS = '1';
  t.after(async () => {
    if (prevAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prevAppData;
    if (prevClabDir === undefined) delete process.env.CLAB_DATA_DIR;
    else process.env.CLAB_DATA_DIR = prevClabDir;
    if (prevSettings === undefined) delete process.env.RHO_AGENT_SETTINGS;
    else process.env.RHO_AGENT_SETTINGS = prevSettings;
    if (prevOnlySettings === undefined) delete process.env.RHO_LOCAL_ACP_ONLY_SETTINGS;
    else process.env.RHO_LOCAL_ACP_ONLY_SETTINGS = prevOnlySettings;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const agentFile = path.join(dir, 'mock-acp.mjs');
  await writeFile(agentFile, MOCK_ACP_AGENT_SCRIPT, 'utf8');

  const alpha = {
    id: 'codex',
    name: 'Codex',
    vendor: 'OpenAI',
    availability: 'ready',
    permissionModes: ['default', 'plan', 'acceptEdits'],
    command: { file: process.execPath, args: [agentFile, 'mock-alpha'] },
    choices: {},
  };
  const beta = {
    id: 'deepseek-harness',
    name: 'DeepSeek Harness',
    vendor: 'DeepSeek',
    availability: 'ready',
    permissionModes: ['default', 'plan', 'acceptEdits'],
    command: { file: process.execPath, args: [agentFile, 'mock-beta'] },
    choices: {},
  };

  // 1. planTeamChatLaunch automatically selects standalone when Clab Desktop is absent!
  const plan = await planTeamChatLaunch({
    wsConfig: null,
    requestedEngine: 'auto',
    requestedMode: 'discussion',
    projectRoot: dir,
    checkGit: async () => false,
    discoverLocal: async () => ({ agents: [alpha, beta], readyCount: 2 }),
  });
  assert.equal(plan.engine, 'standalone');
  assert.deepEqual(plan.members, ['codex', 'deepseek-harness']);

  // 2. Queue a mid-flight steer directive before running discussion
  const teamRunId = 'team-test-steer-1';
  await appendSteerDirective(teamRunId, 'STEER_CHECK focus on calibration', process.env);

  const frames = [];
  const res = await runStandaloneTeam({
    agents: [alpha, beta],
    orchestration: 'discussion',
    prompt: 'Discuss calibration vs DCA',
    cwd: dir,
    permissionMode: 'plan',
    teamRunId,
    env: process.env,
    onFrame: f => frames.push(f),
  });

  assert.equal(res.engine, 'standalone');
  assert.ok(res.sessionId.startsWith('rho-team-'));
  // Round 1 (2 agents) + Round 2 mutual Q&A (2 agents) + Converge (1) = 5 turns!
  assert.equal(res.turns.length, 5);
  assert.equal(res.turns.some(x => x.text.includes('SAW_STEER')), true);
  assert.equal(res.turns.some(x => x.text.includes('SAW_ALPHA')), true);
  assert.equal(res.turns.at(-1).phase, 'converge');
  assert.ok(res.blackboard.decisions.length >= 1);
  assert.ok(res.timeline.events.length >= 5);

  // 3. Local blackboard governance & offline workspace-inspect work without Clab.exe!
  const pinned = await run('blackboard-manage', { action: 'pin', sessionId: res.sessionId, kind: 'decision', text: 'Report both calibration and DCA' }, { check: false, projectRoot: dir });
  assert.equal(pinned.ok, true);
  assert.equal(pinned.engine, 'standalone');

  const resolved = await mutateStandaloneBlackboard(res.sessionId, 'resolve', { version: pinned.state.version }, process.env);
  assert.equal(resolved.state.resolved, true);

  const sessions = await listStandaloneSessions({ projectRoot: dir, projectOnly: true, env: process.env });
  assert.equal(sessions.sessions.length, 1);
  assert.equal(sessions.sessions[0].id, res.sessionId);

  const inspected = await run('workspace-inspect', { kind: 'session', sessionId: res.sessionId }, { check: false, projectRoot: dir });
  assert.equal(inspected.engine, 'standalone');
  assert.ok(inspected.messages.length >= 6);

  const stored = await readStandaloneSession(res.sessionId, process.env);
  assert.equal(stored.blackboard.resolved, true);

  // 4. executeClabPrompt in standalone mode works without Clab.exe!
  const settingsFile = path.join(dir, 'agent-settings.json');
  await writeFile(settingsFile, JSON.stringify({
    added: [
      { backend: 'acp:antigravity-acp-server', name: 'Antigravity', command: { file: process.execPath, args: [agentFile, 'mock-alpha'] } },
      { backend: 'acp:dsh', name: 'DeepSeek Harness', command: { file: process.execPath, args: [agentFile, 'mock-beta'] } },
    ],
    choices: {},
    offered: {},
  }), 'utf8');
  process.env.RHO_AGENT_SETTINGS = settingsFile;

  const chunks = [];
  const acpSession = { cwd: dir, config: { model: 'agent:antigravity', mode: 'direct', permission: 'plan', reasoning_effort: 'auto', engine: 'standalone' } };
  await executeClabPrompt({
    session: acpSession,
    promptBlocks: [{ type: 'text', text: '请拉起多智能体team相互沟通：比较模型A与B' }],
    signal: new AbortController().signal,
    onUpdate: u => { if (u.sessionUpdate === 'agent_message_chunk') chunks.push(u.content.text); },
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  });
  const acpText = chunks.join('');
  assert.match(acpText, /Answer from mock-alpha/);
  assert.match(acpText, /SAW_ALPHA/);
  assert.ok(acpSession.groupClabSessionId?.startsWith('rho-team-'));
});

test('v3.0 full standalone KB, evidence verifier, memstore consolidate/reflect, and checkpoint fork work with ZERO Clab.exe', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rho-v3-kb-'));
  const projDir = path.join(dir, 'project');
  await mkdir(projDir, { recursive: true });
  const prevAppData = process.env.APPDATA;
  const prevClabDir = process.env.CLAB_DATA_DIR;
  const prevSettings = process.env.RHO_AGENT_SETTINGS;
  const prevOnly = process.env.RHO_LOCAL_ACP_ONLY_SETTINGS;
  const prevZotero = process.env.ZOTERO_MCP_URL;
  process.env.APPDATA = dir;
  process.env.CLAB_DATA_DIR = path.join(dir, 'NoClab');
  process.env.RHO_LOCAL_ACP_ONLY_SETTINGS = '1';
  process.env.ZOTERO_MCP_URL = 'disabled';

  const agentFile = path.join(dir, 'mock-acp.mjs');
  await writeFile(agentFile, MOCK_ACP_AGENT_SCRIPT, 'utf8');
  const settingsFile = path.join(dir, 'agent-settings.json');
  await writeFile(settingsFile, JSON.stringify({
    added: [
      { backend: 'acp:antigravity-acp-server', name: 'Antigravity', command: { file: process.execPath, args: [agentFile, 'mock-alpha'] } },
      { backend: 'acp:dsh', name: 'DeepSeek Harness', command: { file: process.execPath, args: [agentFile, 'mock-beta'] } },
    ],
    choices: {},
    offered: {},
  }), 'utf8');
  process.env.RHO_AGENT_SETTINGS = settingsFile;

  t.after(async () => {
    if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData;
    if (prevClabDir === undefined) delete process.env.CLAB_DATA_DIR; else process.env.CLAB_DATA_DIR = prevClabDir;
    if (prevSettings === undefined) delete process.env.RHO_AGENT_SETTINGS; else process.env.RHO_AGENT_SETTINGS = prevSettings;
    if (prevOnly === undefined) delete process.env.RHO_LOCAL_ACP_ONLY_SETTINGS; else process.env.RHO_LOCAL_ACP_ONLY_SETTINGS = prevOnly;
    if (prevZotero === undefined) delete process.env.ZOTERO_MCP_URL; else process.env.ZOTERO_MCP_URL = prevZotero;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // Create sample project files (paper note + package.json)
  await writeFile(path.join(projDir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test', lint: 'eslint .' } }), 'utf8');
  await writeFile(
    path.join(projDir, 'calibration-paper.md'),
    '# Calibration in Clinical Prediction Models\n\nDOI: 10.1016/j.jclinepi.2015.01.001\n\nVan Calster and Vickers showed that miscalibration reduces net benefit at clinical risk thresholds, and decision curve analysis is decisive for clinical deployment.\n',
    'utf8',
  );

  // 1. Index project + add bilingual research note via kb-manage
  const idx = await run('kb-manage', { action: 'index-project', maxFiles: 20 }, { check: false, projectRoot: projDir });
  assert.equal(idx.ok, true);
  assert.ok(idx.indexedCount >= 2);

  const note = await run('kb-manage', {
    action: 'add-note',
    title: '临床预测模型外部验证规范',
    citation: 'TRIPOD+AI 2024',
    text: '外部验证必须同时报告区分度(AUC)、校准斜率与截距，以及临床相关阈值区间的决策曲线净获益。',
  }, { check: false, projectRoot: projDir });
  assert.equal(note.ok, true);

  // 2. Unified knowledge-query across papers (English + Chinese)
  const qEn = await run('knowledge-query', { query: 'miscalibration reduces net benefit', scope: 'paper' }, { check: false, projectRoot: projDir });
  assert.equal(qEn.engine, 'standalone');
  assert.ok(qEn.hits.length >= 1);
  assert.match(qEn.hits[0].title, /Calibration/);

  const qZh = await run('knowledge-query', { query: '校准斜率 决策曲线净获益', scope: 'all' }, { check: false, projectRoot: projDir });
  assert.ok(qZh.hits.length >= 1);

  // 3. Verbatim evidence-verify (verified + quote_mismatch + unverified)
  const ev = await run('evidence-verify', {
    claims: [
      { claim: 'Miscalibration reduces net benefit at clinical risk thresholds', quote: 'miscalibration reduces net benefit' },
      { claim: 'Miscalibration reduces net benefit', quote: 'this fabricated quote does not exist anywhere' },
      { claim: 'Quantum entanglement cures hypertension instantaneously' },
    ],
  }, { check: false, projectRoot: projDir });
  assert.equal(ev.engine, 'standalone-kb');
  assert.equal(ev.results[0].status, 'verified');
  assert.equal(ev.results[0].quoteMatched, true);
  assert.equal(ev.results[1].status, 'quote_mismatch');
  assert.equal(ev.results[2].status, 'unverified');

  // 4. Create standalone team session -> pin -> archive to Memstore -> duplicate pin -> consolidate -> reflect -> checkpoint-fork
  const alpha = { id: 'antigravity', name: 'Antigravity', vendor: 'Google', availability: 'ready', command: { file: process.execPath, args: [agentFile, 'mock-alpha'] }, choices: {} };
  const beta = { id: 'deepseek-harness', name: 'DeepSeek Harness', vendor: 'DeepSeek', availability: 'ready', command: { file: process.execPath, args: [agentFile, 'mock-beta'] }, choices: {} };
  const team = await runStandaloneTeam({ agents: [alpha, beta], orchestration: 'discussion', prompt: 'Compare Cox vs RSF', cwd: projDir, permissionMode: 'plan', env: process.env });

  await run('blackboard-manage', { action: 'pin', sessionId: team.sessionId, kind: 'decision', text: 'Use stratified Cox regression with decision curve analysis' }, { check: false, projectRoot: projDir });
  const arch = await run('blackboard-manage', { action: 'archive', sessionId: team.sessionId }, { check: false, projectRoot: projDir });
  assert.equal(arch.ok, true);
  assert.ok(arch.memstore.archivedCount >= 1);

  const cons = await run('blackboard-manage', { action: 'memstore-consolidate' }, { check: false, projectRoot: projDir });
  assert.equal(cons.ok, true);
  assert.equal(cons.engine, 'standalone');

  const refl = await run('blackboard-manage', { action: 'memstore-reflect', sessionId: team.sessionId }, { check: false, projectRoot: projDir });
  assert.equal(refl.ok, true);
  assert.equal(refl.engine, 'standalone');

  // Checkpoint fork from saved round checkpoint!
  const tl = await run('workspace-inspect', { kind: 'timeline', sessionId: team.sessionId }, { check: false, projectRoot: projDir });
  assert.ok(tl.checkpoints.length >= 2);
  const forked = await run('blackboard-manage', { action: 'checkpoint-fork', checkpointId: tl.checkpoints[0].id }, { check: false, projectRoot: projDir });
  assert.equal(forked.ok, true);
  assert.ok(forked.sessionId.startsWith('rho-team-fork-'));

  // 5. Detached standalone submit-plan + wait-task + delegate-team + wait-batch + list-tasks (ZERO Clab.exe!)
  const planSub = await run('submit-plan', { prompt: 'Plan validation pipeline', focus: 'plan', engine: 'standalone' }, { check: false, projectRoot: projDir });
  assert.equal(planSub.engine, 'standalone');
  assert.ok(planSub.taskId.startsWith('local-plan-'));
  const planDone = await run('wait-task', { taskId: planSub.taskId, timeoutMs: 12000 }, { check: false, projectRoot: projDir });
  assert.equal(planDone.state, 'completed');
  assert.match(planDone.text, /Answer from mock-alpha/);

  const batchSub = await run('delegate-team', { mode: 'blind-review', prompt: 'Review stats', material: 'Draft text', agents: ['antigravity', 'deepseek-harness'], engine: 'standalone' }, { check: false, projectRoot: projDir });
  assert.equal(batchSub.engine, 'standalone');
  assert.equal(batchSub.tasks.length, 2);
  const batchDone = await run('wait-batch', { batchId: batchSub.batchId, timeoutMs: 12000 }, { check: false, projectRoot: projDir });
  assert.equal(batchDone.allTerminal, true);
  assert.equal(batchDone.counts.completed, 2);

  const listed = await run('list-tasks', { limit: 10 }, { check: false, projectRoot: projDir });
  assert.ok(listed.batches.length >= 2);
  assert.ok(listed.nodeTasks.tasks.length >= 3);

  // 6. Native 4-phase Deep Research pipeline + ALL 13/13 workspace-inspect kinds!
  const resSid = 'rho-res-test1234';
  await writeStandaloneResearch({
    sessionId: resSid,
    engine: 'standalone',
    orchestration: 'research',
    permissionMode: 'plan',
    title: 'Test Deep Research',
    prompt: 'Calibration vs AUC in clinical prediction',
    cwd: projDir,
    members: ['antigravity', 'deepseek-harness'],
    status: 'running',
    currentPhase: 'research-plan',
    completedPhases: [],
    kbHits: [],
    plan: null,
    assignments: [],
    evidenceLedger: [],
    review: null,
    report: '',
    error: null,
    stopRequested: false,
    runnerPid: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }, process.env);
  const resDone = await executeStandaloneResearchPipeline(resSid, { env: process.env, agentsOverride: [alpha, beta] });
  assert.equal(resDone.status, 'completed');
  assert.deepEqual(resDone.completedPhases, ['research-plan', 'research-search', 'research-review', 'research-report']);
  assert.ok(resDone.kbHits.length >= 1);
  assert.ok(resDone.evidenceLedger.length >= 2);
  assert.match(resDone.report, /Answer from mock-alpha/);

  // Verify ALL 13/13 workspace-inspect kinds pass with ZERO Clab.exe!
  const all13 = [
    { kind: 'sessions', projectOnly: false },
    { kind: 'session', sessionId: team.sessionId },
    { kind: 'blackboard', sessionId: team.sessionId },
    { kind: 'timeline', sessionId: team.sessionId },
    { kind: 'knowledge-status' },
    { kind: 'library' },
    { kind: 'memstore' },
    { kind: 'research', sessionId: resSid },
    { kind: 'task-board' },
    { kind: 'attention' },
    { kind: 'metrics' },
    { kind: 'runtimes' },
    { kind: 'verify-commands' },
  ];
  for (const args of all13) {
    const out = await run('workspace-inspect', args, { check: false, projectRoot: projDir });
    assert.equal(out.kind, args.kind, `kind=${args.kind}`);
  }
  const verifyCmds = await run('workspace-inspect', { kind: 'verify-commands' }, { check: false, projectRoot: projDir });
  assert.ok(verifyCmds.commands.some(c => c.command === 'npm run test'));

  // 7. Offline acp:clab slash commands (/board, /verify, /kb, /status) work with ZERO Clab.exe!
  for (const cmd of ['/board', '/verify miscalibration reduces net benefit', '/kb Calibration', '/status']) {
    const outChunks = [];
    await executeClabPrompt({
      session: { cwd: projDir, config: { model: 'agent:antigravity', mode: 'direct', permission: 'plan', reasoning_effort: 'auto', engine: 'standalone' } },
      promptBlocks: [{ type: 'text', text: cmd }],
      signal: new AbortController().signal,
      onUpdate: u => { if (u.sessionUpdate === 'agent_message_chunk') outChunks.push(u.content.text); },
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    const combined = outChunks.join('');
    assert.ok(combined.length > 20, `slash command ${cmd} returned content`);
  }

  // 8. Native dispatch smart routing (@mention single-specialist vs complex multi-agent) + @member directed follow-up!
  const directDisp = await runStandaloneTeam({
    agents: [alpha, beta],
    orchestration: 'dispatch',
    prompt: '@DeepSeek 简述过拟合定义',
    cwd: projDir,
    permissionMode: 'plan',
    env: process.env,
  });
  assert.equal(directDisp.turns.length, 1);
  assert.equal(directDisp.turns[0].agentId, 'deepseek-harness');

  const complexDisp = await runStandaloneTeam({
    agents: [alpha, beta],
    orchestration: 'dispatch',
    prompt: '请对比讨论随机生存森林与分层 Cox 回归在多中心临床队列中的验证架构与校准优劣',
    cwd: projDir,
    permissionMode: 'plan',
    env: process.env,
  });
  assert.equal(complexDisp.turns.length, 3); // 2 independent proposals + 1 converge synthesis

  const followDirected = await runStandaloneTeam({
    agents: [alpha, beta],
    orchestration: 'discussion',
    sessionId: team.sessionId,
    prompt: '@DeepSeek 请补充说明 C-index 的局限',
    cwd: projDir,
    permissionMode: 'plan',
    env: process.env,
  });
  assert.equal(followDirected.turns.length, 1);
  assert.equal(followDirected.turns[0].agentId, 'deepseek-harness');
});
