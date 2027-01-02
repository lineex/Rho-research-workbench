import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RhoService } from '../dist/server.js';
import { CheckedClient } from './checked-client.mjs';
import { BrowserClient } from '../dist/browser.js';
import {
  auditRhoPermission,
  collectSessionGrantScopes,
  isReadOnlyShellCommand,
  isSafeAnalysisShellCommand,
} from '../dist/conversation/permission-audit.js';

const shortTemp = process.platform === 'win32' ? (process.env.TEMP || os.tmpdir()) : '/tmp';

test('permission-audit auto-approves safe read/analysis commands for session while blocking destructive commands', () => {
  const headCmd = 'head -2 "E:/NEWSCI/MIMIC/Atico/outputs/conventional_coagulopathy_v2_2/analysis_dataset_v2_2_with_weights.csv" 2>&1 | cut -c1-2000';
  const pyCmd = 'python -c "import pandas as pd; df=pd.read_csv(\'E:/NEWSCI/MIMIC/Atico/outputs/a.csv\'); print(len(df))"';
  assert.equal(isReadOnlyShellCommand(headCmd), true);
  assert.equal(isReadOnlyShellCommand('head -2 foo.csv > leak.txt'), false);
  assert.equal(isSafeAnalysisShellCommand(pyCmd), true);
  assert.equal(isSafeAnalysisShellCommand('python -c "import os; os.remove(\'foo.csv\')"'), false);

  const opts = [
    { id: 'reject_once', name: '拒绝', kind: 'reject_once' },
    { id: 'allow_once', name: '允许一次', kind: 'allow_once' },
    { id: 'allow_always', name: '本会话允许', kind: 'allow_always' },
  ];

  // 1. User mentioned E:\NEWSCI\MIMIC\Atico in prompt -> read-only head|cut and read-only python -c auto-approve with allow_always even with NO mode config (like DeepSeek Harness dsh)!
  const headAudit = auditRhoPermission(
    { id: 'p1', toolCallId: 't1', title: 'Bash (命令访问工作目录外的文件)', details: headCmd, options: opts },
    { cwd: 'E:\\NEWSCI\\MIMIC\\Antico MIMIC', promptTexts: ['"E:\\NEWSCI\\MIMIC\\Atico"查看这个文件夹下的研究'] },
  );
  assert.equal(headAudit.tier, 'safe-read');
  assert.equal(headAudit.autoApproveOptionId, 'allow_always');

  const pyAudit = auditRhoPermission(
    { id: 'p2', toolCallId: 't2', title: 'Bash (命令访问工作目录外的文件)', details: pyCmd, options: opts },
    { cwd: 'E:\\NEWSCI\\MIMIC\\Antico MIMIC', promptTexts: ['"E:\\NEWSCI\\MIMIC\\Atico"查看这个文件夹下的研究'] },
  );
  assert.equal(pyAudit.tier, 'safe-analysis');
  assert.equal(pyAudit.autoApproveOptionId, 'allow_always');

  // 2. Relative sibling File read `File ../Atico/docs/a.md` when prompt mentioned Atico auto-approves!
  const fileAudit = auditRhoPermission(
    { id: 'p3', toolCallId: 't3', title: 'File ../Atico/docs/audit.md', options: [{ id: 'allow', name: 'Allow', kind: 'allow_once' }, { id: 'deny', name: 'Deny', kind: 'reject_once' }] },
    { cwd: 'E:\\NEWSCI\\MIMIC\\Antico MIMIC', promptTexts: ['"E:\\NEWSCI\\MIMIC\\Atico"查看这个文件夹下的研究'] },
  );
  assert.equal(fileAudit.tier, 'safe-read');
  assert.equal(fileAudit.autoApproveOptionId, 'allow');

  // 3. Unmentioned external path in default mode still asks the user!
  const unmentionedAudit = auditRhoPermission(
    { id: 'p4', toolCallId: 't4', title: 'Bash', details: 'head -2 "C:/Users/Someone/secrets.csv"', options: opts },
    { cwd: 'E:\\NEWSCI\\MIMIC\\Antico MIMIC', promptTexts: ['检查当前项目'] },
  );
  assert.equal(unmentionedAudit.autoApproveOptionId, null);

  // 4. Destructive command NEVER auto-approves in autoReview or with sessionGrants!
  const destructiveAudit = auditRhoPermission(
    { id: 'p5', toolCallId: 't5', title: 'Bash', details: 'rm -rf "E:/NEWSCI/MIMIC/Atico"', options: opts },
    {
      cwd: 'E:\\NEWSCI\\MIMIC\\Antico MIMIC',
      promptTexts: ['"E:\\NEWSCI\\MIMIC\\Atico"'],
      config: { permission: 'autoReview' },
      sessionGrants: new Set(['bash-exec', 'safe-read']),
    },
  );
  assert.equal(destructiveAudit.tier, 'dangerous');
  assert.equal(destructiveAudit.autoApproveOptionId, null);

  // 5. Clicking allow_always collects session scopes cleanly
  const scopes = collectSessionGrantScopes(
    { id: 'p6', toolCallId: 't6', title: 'Bash (命令访问工作目录外的文件)', details: 'Rscript run.R', options: opts },
    'allow_always',
    'E:\\NEWSCI\\MIMIC\\Antico MIMIC',
    [],
  );
  assert.ok(scopes.includes('bash-exec'));
  assert.ok(scopes.includes('safe-read'));
});

test('Rho live conversation auto-audits safe external reads and cascades allow_always across stacked pending permissions', async () => {
  const root = await fs.mkdtemp(path.join(shortTemp, 'rho-perm-audit-'));
  const projDir = path.join(root, 'Antico');
  await fs.mkdir(projDir, { recursive: true });
  const peerFile = path.join(root, 'perm-peer.mjs');

  // Fake ACP agent that:
  // - Turn 1 ("check-atico"): asks for read-only `head -2` on user-mentioned external folder (should auto-approve with allow_always!)
  // - Turn 2 ("stacked-rscript"): fires TWO concurrent custom Rscript permission prompts (user clicks allow_always on #1 -> #2 auto-resolves too!)
  await fs.writeFile(peerFile, `
import { createInterface } from 'node:readline';
const out = v => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...v }) + '\\n');
const waiters = new Map();
let seq = 1;
const ask = params => new Promise(resolve => {
  const id = 'perm-' + (seq++);
  waiters.set(id, resolve);
  out({ id, method: 'session/request_permission', params });
});
createInterface({ input: process.stdin }).on('line', async line => {
  const m = JSON.parse(line);
  if (!m.method && m.id !== undefined && waiters.has(m.id)) {
    const r = waiters.get(m.id); waiters.delete(m.id); r(m.result); return;
  }
  const reply = result => out({ id: m.id, result });
  if (m.method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'PermPeer', version: '1.0' } });
  if (m.method === 'session/new') return reply({ sessionId: 's-perm-1', configOptions: [] });
  if (m.method === 'session/prompt') {
    const text = (m.params?.prompt || []).map(b => b.text || '').join(' ');
    const opts = [
      { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
      { optionId: 'allow_once', name: '允许一次', kind: 'allow_once' },
      { optionId: 'allow_always', name: '本会话允许', kind: 'allow_always' },
    ];
    if (text.includes('check-atico')) {
      const r = await ask({
        sessionId: 's-perm-1',
        toolCall: { toolCallId: 'tc-head', title: 'Bash (命令访问工作目录外的文件)', rawInput: { command: 'head -2 "E:/NEWSCI/MIMIC/Atico/outputs/a.csv" 2>&1 | cut -c1-2000' } },
        options: opts,
      });
      out({ method: 'session/update', params: { sessionId: 's-perm-1', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'AUTO=' + (r?.outcome?.optionId || 'none') } } } });
      return reply({ stopReason: 'end_turn' });
    }
    if (text.includes('stacked-rscript')) {
      const [r1, r2] = await Promise.all([
        ask({ sessionId: 's-perm-1', toolCall: { toolCallId: 'tc-r1', title: 'Bash', rawInput: { command: 'Rscript a.R' } }, options: opts }),
        ask({ sessionId: 's-perm-1', toolCall: { toolCallId: 'tc-r2', title: 'Bash', rawInput: { command: 'Rscript b.R' } }, options: opts }),
      ]);
      out({ method: 'session/update', params: { sessionId: 's-perm-1', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'STACK=' + r1?.outcome?.optionId + ',' + r2?.outcome?.optionId } } } });
      return reply({ stopReason: 'end_turn' });
    }
    return reply({ stopReason: 'end_turn' });
  }
});
`, 'utf8');

  const service = await new RhoService({
    root,
    stateDir: path.join(root, '.service'),
    coreBinary: path.join(root, 'absent-core'),
    rscript: 'Rscript',
    backend: 'acp',
    acpCommand: { file: process.execPath, args: [peerFile] },
  }).start();

  try {
    const operator = new CheckedClient({ url: service.url, token: service.adminToken });
    const person = new BrowserClient({ url: service.url });
    const project = await operator.call('project.open', { path: 'Antico' });
    const call = (method, body = {}) => person.call(method, { projectId: project.id, ...body });
    const until = async (read, pred) => {
      for (let i = 0; i < 200; i += 1) {
        const val = await read();
        if (pred(val)) return val;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error('Condition not reached.');
    };

    // Turn 1: user references E:\NEWSCI\MIMIC\Atico -> head -2 auto-approves with allow_always WITHOUT blocking!
    const started = await call('conversation.start', {
      changeId: 'p-t1',
      backend: 'acp',
      text: '"E:\\NEWSCI\\MIMIC\\Atico" check-atico',
    });
    const cid = started.conversation.conversationId;
    const t1 = await until(() => call('conversation.read', { conversationId: cid }), r => r.turns[0].state !== 'running');
    assert.equal(t1.turns[0].state, 'completed');
    assert.match(t1.turns[0].steps[0].text, /AUTO=allow_always/);
    assert.equal(t1.turns[0].permissions[0].state, 'selected');
    assert.equal(t1.turns[0].permissions[0].selected, 'allow_always');

    // Turn 2: two stacked custom Rscript prompts arrive -> clicking allow_always on #1 immediately resolves BOTH #1 and #2!
    await call('conversation.send', { conversationId: cid, changeId: 'p-t2', text: 'stacked-rscript' });
    const waiting = await until(
      () => call('conversation.read', { conversationId: cid }),
      r => (r.turns[1]?.permissions?.filter(p => p.state === 'pending').length ?? 0) === 2,
    );
    const firstPending = waiting.turns[1].permissions.find(p => p.state === 'pending');
    await call('conversation.permission', {
      conversationId: cid,
      turnId: waiting.turns[1].id,
      permissionId: firstPending.id,
      optionId: 'allow_always',
    });
    const t2 = await until(() => call('conversation.read', { conversationId: cid }), r => r.turns[1].state !== 'running');
    assert.equal(t2.turns[1].state, 'completed');
    assert.match(t2.turns[1].steps[0].text, /STACK=allow_always,allow_always/);
  } finally {
    await service.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
