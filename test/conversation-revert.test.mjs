import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RhoService } from '../dist/server.js';
import { CheckedClient } from './checked-client.mjs';
import { BrowserClient } from '../dist/browser.js';
import { disk } from '../dist/conversation-files.js';
import {
  applyTurnRevertFiles,
  captureTurnCheckpoint,
  isSafeProjectRelativePath,
  planTurnRevertFiles,
} from '../dist/conversation/turn-checkpoints.js';

const shortTemp = process.platform === 'win32' ? (process.env.TEMP || os.tmpdir()) : '/tmp';

test('turn-checkpoints validates safe paths and excludes private credentials while restoring/deleting files', async () => {
  assert.equal(isSafeProjectRelativePath('src/a.R'), true);
  assert.equal(isSafeProjectRelativePath('../outside.txt'), false);
  assert.equal(isSafeProjectRelativePath('/etc/passwd'), false);
  assert.equal(isSafeProjectRelativePath('C:/Windows/win.ini'), false);
  assert.equal(isSafeProjectRelativePath('.rho/state.json'), false);
  assert.equal(isSafeProjectRelativePath('.git/HEAD'), false);
  assert.equal(isSafeProjectRelativePath('a\\b.txt'), false);

  const root = await fs.mkdtemp(path.join(shortTemp, 'rho-cp-unit-'));
  try {
    await fs.writeFile(path.join(root, 'keep.txt'), 'v0', 'utf8');
    await fs.writeFile(path.join(root, 'remove-me.txt'), 'orig-remove', 'utf8');
    await fs.writeFile(path.join(root, '.env'), 'SECRET=original', 'utf8');

    const before = await disk(root, 1000);
    await captureTurnCheckpoint(root, 'c-unit', 't1', before);

    // Mutate workspace: edit keep.txt, delete remove-me.txt, create nested added file, edit .env
    await fs.writeFile(path.join(root, 'keep.txt'), 'v1-mutated', 'utf8');
    await fs.unlink(path.join(root, 'remove-me.txt'));
    await fs.mkdir(path.join(root, 'nested', 'deep'), { recursive: true });
    await fs.writeFile(path.join(root, 'nested', 'deep', 'created.txt'), 'brand-new', 'utf8');
    await fs.writeFile(path.join(root, '.env'), 'SECRET=changed', 'utf8');

    const fakeConv = {
      id: 'c-unit',
      turns: [{ id: 't1', files: { changed: [], omitted: 0, partial: false } }],
    };

    const plan = await planTurnRevertFiles(root, fakeConv, 0, 1000);
    assert.equal(plan.hasCheckpoint, true);
    assert.deepEqual(plan.toRestore, ['keep.txt', 'remove-me.txt']);
    assert.deepEqual(plan.toDelete, ['nested/deep/created.txt']);
    assert.equal(plan.skipped.length, 0);

    const applied = await applyTurnRevertFiles(root, fakeConv, 0, 1000);
    assert.deepEqual(applied.restored, ['keep.txt', 'remove-me.txt']);
    assert.deepEqual(applied.deleted, ['nested/deep/created.txt']);
    assert.equal(await fs.readFile(path.join(root, 'keep.txt'), 'utf8'), 'v0');
    assert.equal(await fs.readFile(path.join(root, 'remove-me.txt'), 'utf8'), 'orig-remove');
    await assert.rejects(() => fs.stat(path.join(root, 'nested', 'deep', 'created.txt')));
    // Empty nested directories created after checkpoint are cleanly pruned
    await assert.rejects(() => fs.stat(path.join(root, 'nested')));
    // Sensitive .env file was never captured or overwritten
    assert.equal(await fs.readFile(path.join(root, '.env'), 'utf8'), 'SECRET=changed');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('turn-checkpoints handles legacy turns without a pre-turn checkpoint honestly', async () => {
  const root = await fs.mkdtemp(path.join(shortTemp, 'rho-cp-legacy-'));
  try {
    await fs.writeFile(path.join(root, 'existing.txt'), 'edited-by-legacy-turn', 'utf8');
    await fs.writeFile(path.join(root, 'added.txt'), 'added-by-legacy-turn', 'utf8');
    const legacyConv = {
      id: 'c-legacy',
      turns: [{
        id: 't1',
        files: {
          changed: [
            { path: 'existing.txt', change: 'modified', modifiedAt: new Date().toISOString(), bytes: 21 },
            { path: 'added.txt', change: 'added', modifiedAt: new Date().toISOString(), bytes: 20 },
          ],
          omitted: 0,
          partial: false,
        },
      }],
    };
    const plan = await planTurnRevertFiles(root, legacyConv, 0, 1000);
    assert.equal(plan.hasCheckpoint, false);
    assert.deepEqual(plan.toRestore, []);
    assert.deepEqual(plan.toDelete, ['added.txt']);
    assert.deepEqual(plan.skipped, [{ path: 'existing.txt', reason: 'no-checkpoint' }]);

    const applied = await applyTurnRevertFiles(root, legacyConv, 0, 1000);
    assert.deepEqual(applied.deleted, ['added.txt']);
    assert.deepEqual(applied.skipped, [{ path: 'existing.txt', reason: 'no-checkpoint' }]);
    assert.equal(await fs.readFile(path.join(root, 'existing.txt'), 'utf8'), 'edited-by-legacy-turn');
    await assert.rejects(() => fs.stat(path.join(root, 'added.txt')));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('conversation.revert supports dry-run preview, selective file restore, session reset with prefix re-seeding, and revert to Turn 1', async () => {
  const root = await fs.mkdtemp(path.join(shortTemp, 'rho-revert-e2e-'));
  const projDir = path.join(root, 'Study');
  await fs.mkdir(path.join(projDir, 'notes'), { recursive: true });
  await fs.writeFile(path.join(projDir, 'main.R'), '# version 0\n', 'utf8');
  await fs.writeFile(path.join(projDir, 'notes', 'plan.md'), 'plan v0\n', 'utf8');
  await fs.writeFile(path.join(projDir, 'to-delete.txt'), 'original deletable\n', 'utf8');

  const logFile = path.join(root, 'peer-log.jsonl');
  const peerFile = path.join(root, 'revert-peer.mjs');

  await fs.writeFile(peerFile, `
import { createInterface } from 'node:readline';
import fs from 'node:fs/promises';
import path from 'node:path';

const logFile = ${JSON.stringify(logFile)};
const out = v => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...v }) + '\\n');
let sessionSeq = 0;
let activeSession = null;

createInterface({ input: process.stdin }).on('line', async line => {
  const m = JSON.parse(line);
  const reply = result => out({ id: m.id, result });
  if (m.method === 'initialize') {
    return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'RevertPeer', version: '1.0' } });
  }
  if (m.method === 'session/new') {
    sessionSeq += 1;
    activeSession = 's-rev-' + sessionSeq + '-' + process.pid;
    await fs.appendFile(logFile, JSON.stringify({ event: 'session/new', sessionId: activeSession }) + '\\n');
    return reply({ sessionId: activeSession, configOptions: [] });
  }
  if (m.method === 'session/prompt') {
    const cwd = process.cwd();
    const text = (m.params?.prompt || []).map(b => b.text || '').join('\\n');
    await fs.appendFile(logFile, JSON.stringify({ event: 'session/prompt', sessionId: m.params?.sessionId, text }) + '\\n');
    let answer = 'ok';
    if (text.includes('BLOCK_RUNNING')) {
      out({ method: 'session/update', params: { sessionId: activeSession, update: { sessionUpdate: 'agent_message_chunk', messageId: 'mb', content: { type: 'text', text: 'working...' } } } });
      await new Promise(resolve => setTimeout(resolve, 4000));
      return reply({ stopReason: 'end_turn' });
    }
    if (text.includes('STEP_ONE') && !text.includes('STEP_TWO_RETRY')) {
      await fs.writeFile(path.join(cwd, 'main.R'), '# version 1\\n', 'utf8');
      await fs.mkdir(path.join(cwd, 'out'), { recursive: true });
      await fs.writeFile(path.join(cwd, 'out', 'table1.csv'), 'a,b\\n1,2\\n', 'utf8');
      answer = 'done step 1';
    } else if (text.includes('STEP_TWO_ORIG')) {
      await fs.writeFile(path.join(cwd, 'main.R'), '# version 2\\n', 'utf8');
      await fs.unlink(path.join(cwd, 'to-delete.txt'));
      await fs.mkdir(path.join(cwd, 'out', 'sub'), { recursive: true });
      await fs.writeFile(path.join(cwd, 'out', 'sub', 'figure2.txt'), 'fig2', 'utf8');
      answer = 'done step 2';
    } else if (text.includes('STEP_THREE')) {
      await fs.writeFile(path.join(cwd, 'notes', 'plan.md'), 'plan v1\\n', 'utf8');
      await fs.writeFile(path.join(cwd, 'extra.txt'), 'extra', 'utf8');
      answer = 'done step 3';
    } else if (text.includes('STEP_TWO_RETRY')) {
      await fs.writeFile(path.join(cwd, 'main.R'), '# version 2 retry\\n', 'utf8');
      answer = 'done step 2 retry';
    } else if (text.includes('FRESH_START')) {
      answer = 'fresh ok';
    }
    out({
      method: 'session/update',
      params: {
        sessionId: activeSession,
        update: { sessionUpdate: 'agent_message_chunk', messageId: 'm-' + Date.now(), content: { type: 'text', text: answer } },
      },
    });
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
    const project = await operator.call('project.open', { path: 'Study' });
    const call = (method, body = {}) => person.call(method, { projectId: project.id, ...body });
    const waitTurnDone = async (conversationId, turnId) => {
      for (let i = 0; i < 200; i += 1) {
        const res = await call('conversation.read', { conversationId, limit: 50 });
        const found = res.turns.find(t => t.id === turnId);
        if (found && found.state !== 'running') return res;
        await new Promise(r => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for turn ${turnId}`);
    };

    // Turn 1
    const s1 = await call('conversation.start', { changeId: 'ch-1', backend: 'acp', text: 'STEP_ONE' });
    const cid = s1.conversation.conversationId;
    await waitTurnDone(cid, 't1');

    // Turn 2
    await call('conversation.send', { conversationId: cid, changeId: 'ch-2', text: 'STEP_TWO_ORIG' });
    await waitTurnDone(cid, 't2');

    // Turn 3
    await call('conversation.send', { conversationId: cid, changeId: 'ch-3', text: 'STEP_THREE' });
    const after3 = await waitTurnDone(cid, 't3');
    assert.equal(after3.turns.length, 3);
    assert.deepEqual(
      after3.turns.map(t => ({ id: t.id, state: t.state, problem: t.problem })),
      [
        { id: 't1', state: 'completed', problem: null },
        { id: 't2', state: 'completed', problem: null },
        { id: 't3', state: 'completed', problem: null },
      ],
    );

    // 1. Dry-run preview for reverting to t2
    const preview = await call('conversation.revert', { conversationId: cid, turnId: 't2', dryRun: true });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.prompt, 'STEP_TWO_ORIG');
    assert.equal(preview.revertedTurns, 2);
    assert.equal(preview.files.hasCheckpoint, true);
    assert.deepEqual(preview.files.restored, ['main.R', 'notes/plan.md', 'to-delete.txt']);
    assert.deepEqual(preview.files.deleted, ['extra.txt', 'out/sub/figure2.txt']);
    // Dry run must leave files & turns completely untouched
    assert.equal(await fs.readFile(path.join(projDir, 'main.R'), 'utf8'), '# version 2\n');
    assert.equal((await call('conversation.read', { conversationId: cid, limit: 50 })).turns.length, 3);

    // 2. Revert t3 WITHOUT restoring files (restoreFiles: false)
    const rev3Only = await call('conversation.revert', { conversationId: cid, turnId: 't3', restoreFiles: false });
    assert.equal(rev3Only.dryRun, false);
    assert.equal(rev3Only.prompt, 'STEP_THREE');
    assert.equal(rev3Only.revertedTurns, 1);
    assert.deepEqual(rev3Only.files.restored, []);
    assert.deepEqual(rev3Only.files.deleted, []);
    assert.equal(await fs.readFile(path.join(projDir, 'notes', 'plan.md'), 'utf8'), 'plan v1\n');
    assert.equal(await fs.readFile(path.join(projDir, 'extra.txt'), 'utf8'), 'extra');
    assert.equal((await call('conversation.read', { conversationId: cid, limit: 50 })).turns.length, 2);

    // 3. Revert t2 WITH restoring files (restoreFiles: true)
    const rev2Files = await call('conversation.revert', { conversationId: cid, turnId: 't2', restoreFiles: true });
    assert.equal(rev2Files.dryRun, false);
    assert.equal(rev2Files.prompt, 'STEP_TWO_ORIG');
    assert.equal(rev2Files.revertedTurns, 1);
    assert.deepEqual(rev2Files.files.restored, ['main.R', 'notes/plan.md', 'to-delete.txt']);
    assert.deepEqual(rev2Files.files.deleted, ['extra.txt', 'out/sub/figure2.txt']);
    // Exact pre-t2 state verified on disk: Turn 1 edits kept, Turn 2 & Turn 3 edits rolled back!
    assert.equal(await fs.readFile(path.join(projDir, 'main.R'), 'utf8'), '# version 1\n');
    assert.equal(await fs.readFile(path.join(projDir, 'notes', 'plan.md'), 'utf8'), 'plan v0\n');
    assert.equal(await fs.readFile(path.join(projDir, 'to-delete.txt'), 'utf8'), 'original deletable\n');
    assert.equal(await fs.readFile(path.join(projDir, 'out', 'table1.csv'), 'utf8'), 'a,b\n1,2\n');
    await assert.rejects(() => fs.stat(path.join(projDir, 'extra.txt')));
    await assert.rejects(() => fs.stat(path.join(projDir, 'out', 'sub')));
    const afterRev2 = await call('conversation.read', { conversationId: cid, limit: 50 });
    assert.deepEqual(afterRev2.turns.map(t => t.id), ['t1']);

    // 4. Send a new message after revert -> fresh ACP session seeded with ONLY Turn 1!
    await call('conversation.send', { conversationId: cid, changeId: 'ch-2-retry', text: 'STEP_TWO_RETRY' });
    await waitTurnDone(cid, 't2');
    const logs = (await fs.readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    const sessions = logs.filter(e => e.event === 'session/new').map(e => e.sessionId);
    assert.ok(sessions.length >= 2, 'Expected a fresh ACP session after revert');
    const retryPrompt = logs.filter(e => e.event === 'session/prompt').at(-1);
    assert.ok(retryPrompt.text.includes('STEP_ONE'), 'Expected kept Turn 1 in contextSeed');
    assert.ok(retryPrompt.text.includes('STEP_TWO_RETRY'), 'Expected new prompt');
    assert.equal(retryPrompt.text.includes('STEP_TWO_ORIG'), false, 'Undone Turn 2 must not leak into fresh session');
    assert.equal(retryPrompt.text.includes('STEP_THREE'), false, 'Undone Turn 3 must not leak into fresh session');

    // 5. Revert all the way back to Turn 1 (idx === 0) with file restore -> back to exact initial v0!
    const rev1 = await call('conversation.revert', { conversationId: cid, turnId: 't1', restoreFiles: true });
    assert.equal(rev1.revertedTurns, 2);
    assert.equal(rev1.conversation.turns, 0);
    assert.equal(rev1.conversation.state, 'idle');
    assert.equal(await fs.readFile(path.join(projDir, 'main.R'), 'utf8'), '# version 0\n');
    await assert.rejects(() => fs.stat(path.join(projDir, 'out', 'table1.csv')));
    const emptyRead = await call('conversation.read', { conversationId: cid, limit: 50 });
    assert.deepEqual(emptyRead.turns, []);

    // 6. Send a new first message into the reverted 0-turn conversation -> works cleanly & updates title
    await call('conversation.send', { conversationId: cid, changeId: 'ch-fresh', text: 'FRESH_START' });
    const afterFresh = await waitTurnDone(cid, 't1');
    assert.equal(afterFresh.turns.length, 1);
    assert.equal(afterFresh.conversation.title, 'FRESH_START');

    // 7. Refuse revert while a turn is running
    await call('conversation.send', { conversationId: cid, changeId: 'ch-block', text: 'BLOCK_RUNNING' });
    await assert.rejects(
      () => call('conversation.revert', { conversationId: cid, turnId: 't1', restoreFiles: false }),
      /answering|Stop it/i,
    );
    await call('conversation.stop', { conversationId: cid, turnId: 't2' });
  } finally {
    await service.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
