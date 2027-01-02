import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { formatModelLabel } from '../lib/catalog.mjs';
import {
  classifyAcpFailure,
  mapReasoningEffortForAgent,
  normalizeEffortLevel,
  normalizePermissionMode,
  resolveFirstTokenTimeoutMs,
} from '../lib/engine-guards.mjs';
import {
  isReadOnlyShellCommand,
  isSafeAnalysisShellCommand,
  mapPermissionModeForAgent,
  resolvePermissionDecision,
  runLocalAcpTurn,
} from '../lib/local-acp.mjs';
import http from 'node:http';
import {
  buildConfigOptions,
  discoverClabRoster,
  executeClabPrompt,
  parseSlashDirective,
  streamClabWorkspaceTurn,
} from '../lib/acp-bridge.mjs';
import { runStandaloneTeam } from '../lib/standalone-orchestrator.mjs';
import {
  normalizeContinuousMode,
  parseReviewVerdict,
  parseTaskStatus,
  runContinuousTaskLoop,
} from '../lib/continuous-loop.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLAB_ACP_BIN = path.resolve(HERE, '../bin/clab-acp.mjs');

test('formatModelLabel cleanly unpacks DeepSeek JSON array model names and leaves normal strings intact', () => {
  assert.equal(formatModelLabel('["deepseek-official","deepseek-v4-flash"]'), 'deepseek-v4-flash');
  assert.equal(formatModelLabel('["deepseek-account","deepseek-v4-pro"]'), 'deepseek-v4-pro');
  assert.equal(formatModelLabel('gpt-6.2-sol'), 'gpt-6.2-sol');
  assert.equal(formatModelLabel('gemini-4-neon'), 'gemini-4-neon');
  assert.equal(formatModelLabel(''), '');
});

test('classifyAcpFailure detects Gemini API key missing as auth and empty output as empty-response', () => {
  assert.equal(classifyAcpFailure('Gemini API key is missing or not configured.'), 'auth');
  assert.equal(classifyAcpFailure('Codex 完成了本轮调用，但未返回可见正文。'), 'empty-response');
  assert.equal(resolveFirstTokenTimeoutMs(null, {}, 'low'), 90_000);
  assert.equal(resolveFirstTokenTimeoutMs(null, {}, 'high'), 150_000);
  assert.equal(resolveFirstTokenTimeoutMs(null, {}, 'max'), 210_000);
  assert.equal(resolveFirstTokenTimeoutMs(null, {}, 'persistent'), 210_000);
});

test('permission mode mapping & policy handle autoReview, fullAccess, plan, and Windows grantWrite avoidance', async () => {
  const codexOpts = [
    {
      id: 'mode',
      category: 'mode',
      options: [
        { value: 'read-only' },
        { value: 'workspace-write' },
        { value: 'agent' },
        { value: 'agent-full-access' },
      ],
    },
  ];
  const geminiOpts = [
    { id: 'mode', category: 'mode', options: [{ value: 'default' }, { value: 'autoEdit' }, { value: 'yolo' }, { value: 'plan' }] },
  ];

  assert.deepEqual(mapPermissionModeForAgent('codex', 'fullAccess', codexOpts, 'win32'), { configId: 'mode', value: 'agent-full-access' });
  assert.deepEqual(mapPermissionModeForAgent('gemini', 'fullAccess', geminiOpts, 'win32'), { configId: 'mode', value: 'yolo' });
  // On Windows, acceptEdits and autoReview prefer `agent` over `workspace-write` to prevent ACL grantWrite errors
  assert.deepEqual(mapPermissionModeForAgent('codex', 'acceptEdits', codexOpts, 'win32'), { configId: 'mode', value: 'agent' });
  assert.deepEqual(mapPermissionModeForAgent('codex', 'autoReview', codexOpts, 'win32'), { configId: 'mode', value: 'agent' });
  assert.deepEqual(mapPermissionModeForAgent('codex', 'plan', codexOpts, 'win32'), { configId: 'mode', value: 'read-only' });

  const execReq = {
    sessionId: 'child-sess-1',
    toolCall: { toolCallId: 'tc-1', name: 'run_command', kind: 'execute', rawInput: { command: 'npm test' } },
    options: [
      { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'allow_always', kind: 'allow_always', name: 'Allow always' },
      { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
    ],
  };

  let interactiveCalled = false;
  const interactive = async () => { interactiveCalled = true; return { outcome: { outcome: 'selected', optionId: 'allow_once' } }; };

  // fullAccess immediately auto-approves without blocking on interactive handler
  const fullDecision = await resolvePermissionDecision(execReq, 'fullAccess', interactive);
  assert.equal(fullDecision.outcome.optionId, 'allow_always');
  assert.equal(interactiveCalled, false);

  // autoReview auto-approves non-destructive workspace commands with allow_always ("本会话允许")
  const autoRevDecision = await resolvePermissionDecision(execReq, 'autoReview', interactive);
  assert.equal(autoRevDecision.outcome.optionId, 'allow_always');
  assert.equal(interactiveCalled, false);

  // Read-only Bash inspection (exact screenshot command!) auto-audits to allow_always in acceptEdits, plan, and default with referenced path
  const headCmd = 'head -2 "E:/NEWSCI/MIMIC/Atico/outputs/conventional_coagulopathy_v2_2/analysis_dataset_v2_2_with_weights.csv" 2>&1 | cut -c1-2000';
  assert.equal(isReadOnlyShellCommand(headCmd), true);
  assert.equal(isReadOnlyShellCommand('head -2 foo.csv > out.csv'), false);
  assert.equal(isReadOnlyShellCommand('rm -rf /tmp/foo'), false);

  const pyInspectCmd = 'python -c "import pandas as pd; df=pd.read_csv(\'E:/NEWSCI/MIMIC/Atico/outputs/a.csv\'); print(len(df))"';
  assert.equal(isSafeAnalysisShellCommand(pyInspectCmd), true);
  assert.equal(isSafeAnalysisShellCommand('python -c "import os; os.remove(\'E:/NEWSCI/MIMIC/Atico/a.csv\')"'), false);

  const dshHeadReq = {
    sessionId: 'dsh-1',
    toolCall: { toolCallId: 'tc-head', title: 'Bash (命令访问工作目录外的文件)', kind: 'execute', rawInput: { command: headCmd } },
    options: [
      { optionId: 'reject_once', kind: 'reject_once', name: '拒绝' },
      { optionId: 'allow_once', kind: 'allow_once', name: '允许一次' },
      { optionId: 'allow_always', kind: 'allow_always', name: '本会话允许' },
    ],
  };
  const dshAcceptEdits = await resolvePermissionDecision(dshHeadReq, 'acceptEdits', interactive);
  assert.equal(dshAcceptEdits.outcome.optionId, 'allow_always');
  assert.equal(interactiveCalled, false);

  // Even in default mode, a safe-read targeting a path explicitly referenced in the user's prompt auto-approves!
  const dshDefaultPromptPath = await resolvePermissionDecision(dshHeadReq, 'default', interactive, {
    cwd: 'E:\\NEWSCI\\MIMIC\\Antico MIMIC',
    promptReferencedPaths: ['e:/newsci/mimic/atico'],
  });
  assert.equal(dshDefaultPromptPath.outcome.optionId, 'allow_always');
  assert.equal(interactiveCalled, false);

  // Clicking allow_always ("本会话允许") ONCE remembers the scope in sessionGrants so subsequent matching commands do not re-prompt!
  const sessionGrants = new Set();
  let customInteractiveCount = 0;
  const customInteractive = async () => {
    customInteractiveCount += 1;
    return { outcome: { outcome: 'selected', optionId: 'allow_always' } };
  };
  const nonReadExecReq = {
    sessionId: 'dsh-2',
    toolCall: { toolCallId: 'tc-r', title: 'Bash', kind: 'execute', rawInput: { command: 'Rscript run_model.R' } },
    options: dshHeadReq.options,
  };
  const firstGrant = await resolvePermissionDecision(nonReadExecReq, 'default', customInteractive, { sessionGrants });
  assert.equal(firstGrant.outcome.optionId, 'allow_always');
  assert.equal(customInteractiveCount, 1);
  const secondGrant = await resolvePermissionDecision(nonReadExecReq, 'default', customInteractive, { sessionGrants });
  assert.equal(secondGrant.outcome.optionId, 'allow_always');
  assert.equal(customInteractiveCount, 1);

  // Destructive commands are NEVER auto-approved even if sessionGrants has bash-exec!
  const rmReq = {
    sessionId: 'dsh-3',
    toolCall: { toolCallId: 'tc-rm', title: 'Bash', kind: 'execute', rawInput: { command: 'rm -rf /important' } },
    options: dshHeadReq.options,
  };
  let rmAsked = false;
  await resolvePermissionDecision(rmReq, 'autoReview', async () => { rmAsked = true; return { outcome: { outcome: 'selected', optionId: 'reject_once' } }; }, { sessionGrants });
  assert.equal(rmAsked, true);

  // plan rejects write/execute cleanly via reject_once (never cancelled!)
  const planDecision = await resolvePermissionDecision(execReq, 'plan', interactive);
  assert.equal(planDecision.outcome.optionId, 'reject_once');
  assert.equal(interactiveCalled, false);

  // default forwards to interactive handler
  const defDecision = await resolvePermissionDecision(execReq, 'default', interactive);
  assert.equal(defDecision.outcome.optionId, 'allow_once');
  assert.equal(interactiveCalled, true);

  assert.equal(normalizePermissionMode('auto-review'), 'autoReview');
  assert.equal(normalizePermissionMode('full-access'), 'fullAccess');
});

test('reasoning effort mapping adapts every tier cleanly across Codex, Antigravity, and DeepSeek Harness', () => {
  const codexVals = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
  const agyVals = ['low', 'medium', 'high', 'xhigh'];
  const dshVals = ['off', 'low', 'high', 'max'];

  assert.equal(mapReasoningEffortForAgent(codexVals, 'ultra'), 'ultra');
  assert.equal(mapReasoningEffortForAgent(codexVals, 'persistent'), 'persistent');
  assert.equal(mapReasoningEffortForAgent(agyVals, 'max'), 'xhigh');
  assert.equal(mapReasoningEffortForAgent(agyVals, 'ultra'), 'xhigh');
  assert.equal(mapReasoningEffortForAgent(dshVals, 'medium'), 'high');
  assert.equal(mapReasoningEffortForAgent(dshVals, 'off'), 'off');
  assert.equal(mapReasoningEffortForAgent(dshVals, 'persistent'), 'max');
  assert.equal(normalizeEffortLevel('none'), 'off');

  const opts = buildConfigOptions({
    readyAgents: [
      { id: 'codex', name: 'Codex', vendor: 'OpenAI', defaultModel: 'gpt-6.2-sol' },
      { id: 'deepseek-harness', name: 'DeepSeek Harness', vendor: 'DeepSeek', defaultModel: '["deepseek-official","deepseek-v4-flash"]' },
    ],
  }, { permission: 'fullAccess', reasoning_effort: 'ultra', continuous_mode: 'until-done' });

  const effortOpt = opts.find(o => o.id === 'reasoning_effort');
  const permOpt = opts.find(o => o.id === 'permission');
  const contOpt = opts.find(o => o.id === 'continuous_mode');
  const modelOpt = opts.find(o => o.id === 'model');

  assert.equal(effortOpt.currentValue, 'ultra');
  assert.ok(effortOpt.options.some(o => o.value === 'persistent'));
  assert.equal(permOpt.currentValue, 'fullAccess');
  assert.ok(permOpt.options.some(o => o.value === 'autoReview'));
  assert.ok(permOpt.options.some(o => o.value === 'fullAccess'));
  assert.equal(contOpt.currentValue, 'until-done');
  // DeepSeek description should display clean `deepseek-v4-flash`, not raw JSON array
  const dshEntry = modelOpt.options[0].options.find(o => o.value === 'agent:deepseek-harness');
  assert.match(dshEntry.description, /deepseek-v4-flash/);
  assert.doesNotMatch(dshEntry.description, /\["deepseek-official"/);
});

test('continuous-loop parses TASK_STATUS, iterates until verified, triggers rework on review issues, and guards stalls', async () => {
  assert.equal(normalizeContinuousMode('off', { reasoningEffort: 'persistent' }), 'until-done');
  assert.equal(normalizeContinuousMode('off', { reasoningEffort: 'persistent', permissionMode: 'autoReview' }), 'until-verified');
  assert.equal(parseSlashDirective('/goal 完成全部回归测试').continuousOverride, 'until-done');
  assert.equal(parseSlashDirective('/continuous 核验并修复全部缺陷').continuousOverride, 'until-verified');

  assert.equal(parseTaskStatus('已修复一半\n<TASK_STATUS state="continue" progress="50%">还需补跑测试</TASK_STATUS>').state, 'continue');
  assert.equal(parseTaskStatus('全部完成\n<TASK_STATUS state="complete" progress="100%">done</TASK_STATUS>').state, 'complete');
  assert.equal(parseTaskStatus('需要权限\n<TASK_STATUS state="blocked">请确认数据库密码</TASK_STATUS>').state, 'blocked');
  assert.equal(parseReviewVerdict('审阅完毕 {"verdict":"issues","summary":"缺少边界测试"}').verdict, 'issues');

  // Multi-cycle progression + auto-review failure -> rework -> pass!
  const calls = [];
  let verifyCount = 0;
  const res = await runContinuousTaskLoop({
    originalPrompt: '实现功能并补全测试',
    maxCycles: 5,
    requireVerify: true,
    executeCycle: async ({ cycle, reviewIssues }) => {
      calls.push({ cycle, hasReviewIssues: Boolean(reviewIssues) });
      if (cycle === 1) {
        return { text: '完成了代码修改。\n<TASK_STATUS state="continue" progress="代码完成">待补全单元测试</TASK_STATUS>' };
      }
      if (cycle === 2) {
        return { text: '补全了单元测试。\n<TASK_STATUS state="complete" progress="全部完成">无</TASK_STATUS>' };
      }
      return { text: '已按审查意见补齐边界测试并全部通过。\n<TASK_STATUS state="complete" progress="返工完成">无</TASK_STATUS>' };
    },
    verifyCycle: async () => {
      verifyCount += 1;
      if (verifyCount === 1) {
        return { text: '发现缺口：{"verdict":"issues","summary":"缺少空输入边界测试"}' };
      }
      return { text: '核验完毕：{"verdict":"pass","summary":"实现与边界测试均完整"}' };
    },
  });

  assert.equal(res.reason, 'verified');
  assert.equal(res.verified, true);
  assert.equal(res.cyclesRun, 3);
  assert.equal(calls[2].hasReviewIssues, true);

  // Stall guard stops cleanly after 2 identical zero-progress cycles
  const stalled = await runContinuousTaskLoop({
    originalPrompt: '重复卡住的任务',
    maxCycles: 5,
    executeCycle: async () => ({ text: '仍在等待。\n<TASK_STATUS state="continue">等待同一事件</TASK_STATUS>' }),
  });
  assert.equal(stalled.reason, 'stalled');
  assert.equal(stalled.cyclesRun, 3);
});

test('local-acp: empty-output turn throws empty-response error, and active streaming survives past idle timeout', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clab-local-acp-'));
  const mockCli = path.join(tmpDir, 'mock-acp.mjs');
  await fs.writeFile(mockCli, `
import readline from 'node:readline';
const mode = process.env.MOCK_MODE || 'empty';
const rl = readline.createInterface({ input: process.stdin });
const send = o => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
rl.on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1 } });
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 'child-123', configOptions: [] } });
  if (m.method === 'session/close') return send({ id: m.id, result: {} });
  if (m.method === 'session/prompt') {
    if (mode === 'empty') {
      return send({ id: m.id, result: { stopReason: 'end_turn' } });
    }
    if (mode === 'slow-active') {
      // Stream 4 chunks spaced 220ms apart (total 880ms > timeoutMs=500ms, yet idle < 500ms!)
      let i = 0;
      const iv = setInterval(() => {
        i += 1;
        send({ method: 'session/update', params: { sessionId: 'child-123', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'chunk-' + i + ' ' } } } });
        if (i >= 4) {
          clearInterval(iv);
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
      }, 220);
    }
  }
});
`, 'utf8');

  try {
    const baseAgent = { id: 'mock', name: 'Mock', command: { file: process.execPath, args: [mockCli] } };

    // 1. Empty response must NOT silently return status ok — must throw empty-response!
    await assert.rejects(
      () => runLocalAcpTurn({
        agent: { ...baseAgent, extraEnv: { MOCK_MODE: 'empty' } },
        cwd: tmpDir,
        prompt: 'hello',
        autoRecover: false,
      }),
      err => err.category === 'empty-response' && /未返回可见正文/.test(err.message),
    );

    // 2. Actively streaming CLI must NOT be killed by fixed session/prompt RPC timeout!
    const activeRes = await runLocalAcpTurn({
      agent: { ...baseAgent, extraEnv: { MOCK_MODE: 'slow-active' } },
      cwd: tmpDir,
      prompt: 'stream slowly',
      timeoutMs: 500,
      firstTokenTimeoutMs: 450,
      autoRecover: false,
    });
    assert.match(activeRes.text, /chunk-1 chunk-2 chunk-3 chunk-4/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('standalone-orchestrator skips permanently auth-failed member in round 2 and triggers autoReview rework', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clab-orch-'));
  const prevAppData = process.env.APPDATA;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.APPDATA = tmpDir;
  process.env.XDG_CONFIG_HOME = tmpDir;

  try {
    const calls = [];
    const frames = [];
    let codexCalls = 0;
    const agents = [
      { id: 'codex', name: 'Codex', vendor: 'OpenAI', defaultModel: 'gpt-6.2-sol', availability: 'ready', permissionModes: ['default', 'plan', 'acceptEdits', 'autoReview', 'fullAccess'] },
      { id: 'deepseek-harness', name: 'DeepSeek Harness', vendor: 'DeepSeek', defaultModel: '["deepseek-official","deepseek-v4-flash"]', availability: 'ready', permissionModes: ['default', 'plan', 'acceptEdits', 'autoReview', 'fullAccess'] },
      { id: 'gemini', name: 'Gemini CLI', vendor: 'Google', defaultModel: 'auto', availability: 'ready', permissionModes: ['default', 'plan', 'acceptEdits', 'autoReview', 'fullAccess'] },
    ];

    const res = await runStandaloneTeam({
      agents,
      orchestration: 'discussion',
      prompt: '评估 MIMIC 队列设计',
      cwd: tmpDir,
      permissionMode: 'autoReview',
      onFrame: f => frames.push(f),
      runTurnFn: async ({ agent, prompt }) => {
        calls.push(agent.id);
        if (agent.id === 'gemini') {
          const e = new Error('Gemini API key is missing or not configured.');
          e.category = 'auth';
          e.firstTokenSeen = false;
          throw e;
        }
        if (/自动审查模式/.test(prompt)) {
          return { text: '审查意见：缺少时间零点定义。{"verdict":"issues","summary":"缺少时间零点定义"}', model: 'deepseek-v4-flash', tokens: 120, durationMs: 50 };
        }
        if (/独立自动审查发现了以下缺陷/.test(prompt)) {
          return { text: '已补充时间零点（first acute trauma ICU admission）定义并核验完成。', model: 'gpt-6.2-sol', tokens: 150, durationMs: 50 };
        }
        codexCalls += 1;
        return { text: `${agent.name} 的论点 #${codexCalls}`, model: agent.id === 'deepseek-harness' ? 'deepseek-v4-flash' : 'gpt-6.2-sol', tokens: 100, durationMs: 50 };
      },
    });

    // Gemini should only be called ONCE (Round 1), NEVER re-spawned in Round 2!
    assert.equal(calls.filter(id => id === 'gemini').length, 1);
    // DeepSeek run_start frame should format model cleanly without raw JSON
    const dshStart = frames.find(f => f.type === 'run_start' && f.agentId === 'deepseek-harness');
    assert.equal(dshStart.model, 'deepseek-v4-flash');
    // Auto-Review mode should have run both `auto-verify` and `rework` phases!
    assert.ok(res.turns.some(t => t.phase === 'auto-verify'));
    assert.ok(res.turns.some(t => t.phase === 'rework'));
  } finally {
    if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('clab-acp preserves parent sessionId when forwarding child permission requests and updates reasoning_effort live', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clab-acp-perm-'));
  const childCli = path.join(tmpDir, 'perm-agent.mjs');
  const settingsFile = path.join(tmpDir, 'agent-settings.json');

  await fs.writeFile(childCli, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = o => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
let permWaiter = null;
rl.on('line', line => {
  const m = JSON.parse(line);
  if (m.id === 'perm-1' && !m.method && permWaiter) { permWaiter(m.result); permWaiter = null; return; }
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1 } });
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 'CHILD-SESSION-999', configOptions: [{ id: 'reasoning_effort', category: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }, { value: 'ultra' }] }] } });
  if (m.method === 'session/set_config_option') return send({ id: m.id, result: { configOptions: [] } });
  if (m.method === 'session/close') return send({ id: m.id, result: {} });
  if (m.method === 'session/prompt') {
    // Emit a permission request embedding the CHILD's own sessionId!
    new Promise(resolve => {
      permWaiter = resolve;
      send({
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId: 'CHILD-SESSION-999',
          toolCall: { toolCallId: 'tc-99', name: 'run_command', kind: 'execute', rawInput: { command: 'echo hi' } },
          options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow' }, { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' }],
        },
      });
    }).then(permRes => {
      const text = permRes?.outcome?.optionId === 'allow_once' ? 'APPROVED_OK' : 'REJECTED_OR_CANCELLED';
      send({ method: 'session/update', params: { sessionId: 'CHILD-SESSION-999', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
      send({ id: m.id, result: { stopReason: 'end_turn' } });
    });
  }
});
`, 'utf8');

  await fs.writeFile(settingsFile, JSON.stringify({
    format: 1,
    added: [{ backend: 'acp:mockchild', name: 'MockChild', command: { file: process.execPath, args: [childCli] } }],
    choices: {},
    offered: {},
  }), 'utf8');

  const child = spawn(process.execPath, [CLAB_ACP_BIN], {
    cwd: tmpDir,
    env: {
      ...process.env,
      APPDATA: tmpDir,
      XDG_CONFIG_HOME: tmpDir,
      RHO_AGENT_SETTINGS: settingsFile,
      RHO_LOCAL_ACP_ONLY_SETTINGS: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map();
  let seq = 1;
  let parentSessionId = null;
  let forwardedPermSessionId = null;
  const streamed = [];
  const configUpdates = [];

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', line => {
    const m = JSON.parse(line);
    if (m.id !== undefined && !m.method && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message));
      else p.resolve(m.result);
      return;
    }
    if (m.method === 'session/request_permission' && m.id !== undefined) {
      forwardedPermSessionId = m.params?.sessionId;
      // Mirror Rho's exact check in AcpConversation: reject/cancel if sessionId mismatches parent!
      const ok = forwardedPermSessionId === parentSessionId;
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: m.id,
        result: ok ? { outcome: { outcome: 'selected', optionId: 'allow_once' } } : { outcome: { outcome: 'cancelled' } },
      }) + '\n');
      return;
    }
    if (m.method === 'session/update') {
      const u = m.params?.update;
      if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.text) streamed.push(u.content.text);
      if (u?.sessionUpdate === 'config_option_update') configUpdates.push(u.configOptions);
    }
  });

  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = seq++;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  try {
    await rpc('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    const created = await rpc('session/new', { cwd: tmpDir, mcpServers: [] });
    parentSessionId = created.sessionId;
    assert.ok(parentSessionId.startsWith('clab-'));

    // Update reasoning_effort live -> persistent auto-promotes continuous_mode!
    const setRes = await rpc('session/set_config_option', {
      sessionId: parentSessionId,
      configId: 'reasoning_effort',
      value: 'persistent',
    });
    assert.equal(setRes.configOptions.find(o => o.id === 'reasoning_effort').currentValue, 'persistent');
    assert.equal(setRes.configOptions.find(o => o.id === 'continuous_mode').currentValue, 'until-done');
    assert.ok(configUpdates.length >= 1);

    // Switch back to off + default permission so we test permission forwarding cleanly
    await rpc('session/set_config_option', { sessionId: parentSessionId, configId: 'continuous_mode', value: 'off' });
    await rpc('session/set_config_option', { sessionId: parentSessionId, configId: 'reasoning_effort', value: 'ultra' });
    await rpc('session/set_config_option', { sessionId: parentSessionId, configId: 'permission', value: 'default' });

    const promptRes = await rpc('session/prompt', {
      sessionId: parentSessionId,
      prompt: [{ type: 'text', text: 'run echo' }],
    });
    assert.equal(promptRes.stopReason, 'end_turn');
    assert.equal(forwardedPermSessionId, parentSessionId);
    assert.match(streamed.join(''), /APPROVED_OK/);
  } finally {
    rl.close();
    const exited = new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', resolve);
      setTimeout(resolve, 1500).unref?.();
    });
    child.kill();
    await exited;
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
});

test('acp-bridge: engine=auto prefers Native ACP Engine when preferStandalone is set, and external stream deduplicates errors & adds custom-provider 401 guidance', async () => {
  // 1. Duplicate error frames (block_open error + error frame) must be emitted ONCE, and 401 on api.openai.com gets guidance
  const errMsg = 'unexpected status 401 Unauthorized: Incorrect API key provided: sk-test***1234, url: https://api.openai.com/v1/responses, auth error code: invalid_api_key';
  const frames = [
    { type: 'group_init', sessionId: 'gs-err-1', orchestration: 'review' },
    { type: 'run_start', runId: 'r1', sessionId: 'gs-err-1', agentId: 'codex', modelEffective: 'gpt-6.3-astra', phase: 'review-facts' },
    { type: 'block_open', runId: 'r1', block: { id: 'b1', type: 'error', message: errMsg } },
    { type: 'error', runId: 'r1', message: errMsg },
    { type: 'turn_done', runId: 'r1', agentId: 'codex' },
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
      body: { message: 'review', agentIds: ['codex'], orchestration: 'review' },
      signal: new AbortController().signal,
      isGroup: true,
      onUpdate: u => { if (u.sessionUpdate === 'agent_message_chunk') chunks.push(u.content.text); },
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    const full = chunks.join('');
    const occurrences = (full.match(/\*\*Clab 错误\*\*/g) || []).length;
    assert.equal(occurrences, 1, `Expected deduplicated single error, got ${occurrences}:\n${full}`);
    assert.match(full, /Native ACP Engine/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }

  // 2. discoverClabRoster({ engine: 'auto', preferStandalone: true }) chooses standalone over external wsConfig when local CLIs exist
  const fakeWsServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ agents: [{ id: 'codex', name: 'Codex', status: { availability: 'ready', installed: true } }] }));
  });
  fakeWsServer.listen(0, '127.0.0.1');
  await new Promise(resolve => fakeWsServer.once('listening', resolve));
  try {
    const wsConfig = { workspaceUrl: `http://127.0.0.1:${fakeWsServer.address().port}`, workspaceToken: null };
    const roster = await discoverClabRoster({ engine: 'auto', preferStandalone: true, wsConfig });
    if (roster.standaloneLive) {
      assert.equal(roster.engine, 'standalone');
      assert.equal(roster.live, false);
    }
  } finally {
    await new Promise(resolve => fakeWsServer.close(resolve));
  }
});

test('local-acp: rescues tool-then-silent end_turn via same-session synthesis nudge without wasting context', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'clab-nudge-'));
  const mockCli = path.join(tmpDir, 'mock-silent-after-tools.mjs');
  await fs.writeFile(mockCli, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = o => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
let promptCount = 0;
rl.on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1 } });
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 's-nudge-1', configOptions: [] } });
  if (m.method === 'session/close') return send({ id: m.id, result: {} });
  if (m.method === 'session/prompt') {
    promptCount += 1;
    if (promptCount === 1) {
      // Simulate Antigravity CLI executing tools + consuming tokens, then ending turn with empty visible text!
      send({ method: 'session/update', params: { sessionId: 's-nudge-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', name: 'Read', title: 'Read study.md' } } });
      send({ method: 'session/update', params: { sessionId: 's-nudge-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed' } } });
      send({ method: 'session/update', params: { sessionId: 's-nudge-1', update: { sessionUpdate: 'usage_update', used: 12345 } } });
      return send({ id: m.id, result: { stopReason: 'end_turn' } });
    }
    // Same-session synthesis nudge!
    send({ method: 'session/update', params: { sessionId: 's-nudge-1', update: { sessionUpdate: 'agent_message_chunk', content: [{ type: 'text', text: 'NUDGE_RESCUED: {"verdict":"pass","summary":"核验通过"}' }] } } });
    return send({ id: m.id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');

  try {
    const res = await runLocalAcpTurn({
      agent: { id: 'antigravity', name: 'Antigravity CLI', command: { file: process.execPath, args: [mockCli] } },
      cwd: tmpDir,
      prompt: '独立审查结果',
      permissionMode: 'plan',
      autoRecover: false,
    });
    assert.match(res.text, /NUDGE_RESCUED/);
    assert.equal(res.tools.length, 1);
    assert.equal(res.tokens, 12345);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
});
