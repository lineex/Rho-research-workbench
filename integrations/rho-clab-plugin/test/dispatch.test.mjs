import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildConfigOptions, executeClabPrompt, resolveTargetFromConfig } from '../lib/acp-bridge.mjs';
import { hasWorktreeBase, planWorkspaceTurn } from '../lib/dispatch.mjs';
import { isolateConfig } from './fixture-env.mjs';

const agent = (id, availability = 'ready', permissionModes = ['default', 'plan']) =>
  ({ id, name: id, availability, installed: true, permissionModes });
const codex = agent('codex');
const gemini = agent('gemini');
const unavailable = { ...gemini, availability: 'unknown', runtimeFailed: true };
const saved = { model: 'team:codex+gemini', reasoning_effort: 'max', mode: 'direct', permission: 'default' };
const rosterOf = allAgents => ({ live: true, allAgents, readyAgents: allAgents.filter(a => a.availability === 'ready') });

async function plan(agents, { config, group, prior, git = false, text = 'task' } = {}) {
  const roster = rosterOf(agents);
  const session = { config: { ...saved, ...config }, groupClabSessionId: group, groupClabAgentIds: prior };
  const target = resolveTargetFromConfig(session.config, roster);
  return planWorkspaceTurn({ target, roster, session, text, checkGit: async () => git });
}

test('legacy team survives ACP restore; an unavailable Gemini leaves a directed Codex turn in the original group', async () => {
  const roster = rosterOf([codex, unavailable, agent('other')]);
  assert.equal(buildConfigOptions(roster, saved)[0].currentValue, saved.model);
  const p = await plan(roster.allAgents, { group: 'previous' });
  assert.equal(p.kind, 'group');
  assert.equal(p.sessionId, 'previous');
  assert.deepEqual(p.replyTarget, { agentId: 'codex' });
  assert.deepEqual(p.ids, ['codex']);
  assert.equal(p.permission, 'default');
  assert.equal(p.effort, 'xhigh');
  assert.equal((await plan(roster.allAgents)).kind, 'direct');
});

test('an unverified installed member may respond alone, never as an unverified group worker', async () => {
  const p = await plan([agent('codex', 'unknown'), unavailable]);
  assert.deepEqual(p.ids, ['codex']);
  assert.equal(p.kind, 'direct');
  assert.match(p.notes.join(''), /尚未验证/);
  await assert.rejects(plan([agent('codex', 'needs-auth'), unavailable, agent('unselected')]), /未发送问题/);
});

test('auto team reduced to one member keeps the old group and ignores quoted addresses and mail', async () => {
  const text = 'Contact name@domain.org\n> @gemini\n`@gemini` is an example\n```\n@Gemini\n```';
  const p = await plan([codex, unavailable], { config: { model: 'team:auto' }, group: 'old', prior: ['codex', 'gemini'], text });
  assert.equal(p.sessionId, 'old');
  assert.deepEqual(p.replyTarget, { agentId: 'codex' });
  assert.equal(p.message, text);
  await assert.rejects(plan([codex, unavailable], { text: '@gemini only' }), /未发送问题/);
});

test('explicit recipients do not fan out to the whole team, and mentions do not override cross-check', async () => {
  const text = '请 @codex 与 ＠Gemini 分别说明，保留 `@codex`。';
  const team = await plan([codex, gemini, agent('other')], { config: { model: 'team:codex+gemini+other' }, text });
  assert.deepEqual(team.ids, ['codex', 'gemini']);
  assert.equal(team.orchestration, 'relay');
  assert.equal(team.message, '请 @\u2060codex 与 ＠\u2060Gemini 分别说明，保留 `@codex`。');
  const cross = await plan([codex, gemini], { config: { mode: 'ai-cross' }, text });
  assert.equal(cross.orchestration, 'ai-cross');
  assert.equal(cross.message, team.message);
  const lookup = await plan([codex, gemini], { config: { mode: 'relay' }, text: '请大家分头检索资料' });
  assert.match(lookup.message, /^请按顺序接力：\n请大家分头检索资料$/);
});

test('a plan cannot use an ask-only or unsupported client, including via automatic team selection', async () => {
  const askOnly = agent('gemini', 'ready', ['default']);
  const config = { permission: 'plan' };
  const p = await plan([codex, askOnly], { config });
  assert.equal(p.permission, 'plan');
  assert.deepEqual(p.ids, ['codex']);
  await assert.rejects(plan([agent('codex', 'ready', []), askOnly], { config }), /plan/);
  const many = ['a', 'b', 'c', 'd'].map(id => agent(id, 'ready', ['default']));
  const auto = await plan([...many, codex], { config: { ...config, model: 'team:auto' } });
  assert.deepEqual(auto.ids, ['codex']);
  await assert.rejects(plan([codex, unavailable], { config: { mode: 'blind-review' } }), /未发送材料/);
});

test('auto dispatch, leader and compare use serial relay outside Git; retain Git parallel modes and independent review', async () => {
  for (const mode of ['direct', 'leader', 'broadcast']) {
    for (const permission of ['plan', 'default', 'acceptEdits']) {
      const agents = ['codex', 'gemini'].map(id => agent(id, 'ready', [permission]));
      const config = { mode, permission };
      const local = await plan(agents, { config });
      assert.equal(local.orchestration, 'relay');
      assert.equal(local.permission, permission);
      const isolated = await plan(agents, { config, git: true });
      assert.equal(isolated.orchestration, mode === 'direct' ? 'dispatch' : mode);
    }
  }
  const blind = await plan([codex, gemini], { config: { mode: 'blind-review' } });
  assert.equal(blind.orchestration, 'blind-review');
  const multi = await plan([codex, gemini], { text: '@codex ＠gemini compare, name@example.org' });
  assert.doesNotMatch(multi.message, /[@＠](codex|gemini)/);
  assert.match(multi.message, /name@example.org/);
});

test('worktree probe is read-only and distinguishes a directory, an unborn repository, and a committed tree', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rho-clab-git-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(await hasWorktreeBase(dir), false);
  assert.deepEqual(await readdir(dir), []);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { windowsHide: true });
  git('init', '-q');
  assert.equal(await hasWorktreeBase(dir), false);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=.no-hooks', 'commit', '-q', '--allow-empty', '-m', 'isolated test fixture');
  assert.equal(await hasWorktreeBase(dir), true);
});

test('an explicit zero-dispatch may recover once; no replay after any run, approval, interruption or incomplete stream', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rho-clab-race-'));
  isolateConfig(t, dir, dir);
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'project'));
  await writeFile(path.join(dir, 'harness-token.json'), JSON.stringify({ token: 'temporary-fixture-only', port: 41999 }));
  const note = { type: 'group_note', text: '没有符合本轮权限要求的执行成员，未派发任务。' };
  const done = { type: 'done', teamCompleted: false };
  const stream = frames => new Response(frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join(''));
  let groups, direct, frames, controller, cancel, noReady, fail, request;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const endpoint = new URL(url).pathname;
    if (endpoint === '/api/agents') {
      return Response.json({ agents: ['codex', 'gemini'].map(id => ({
        id, status: { availability: noReady ? 'unknown' : 'ready', installed: true,
          ...(noReady ? { lastError: id === 'codex' ? '独立审阅需要支持临时会话的 Codex，以及已绑定的模型。' : 'spawn ENAMETOOLONG' } : {}) },
        permissionSupport: { enforced: ['plan', 'default'] },
      })) });
    }
    if (endpoint === '/api/model-catalog') return Response.json({});
    if (endpoint === '/api/permission-response') {
      assert.equal(JSON.parse(options.body).behavior, 'deny');
      return Response.json({});
    }
    request = JSON.parse(options.body);
    if (endpoint === '/api/group-chat') {
      groups++;
      if (fail) throw Error('disconnected');
      if (cancel) controller.abort();
      return stream(frames);
    }
    if (endpoint === '/api/chat') {
      direct++;
      return stream([{ type: 'run_start', runId: 'r' }, { type: 'run_end', runId: 'r' }]);
    }
    throw Error('unexpected endpoint');
  });
  const send = async () => {
    groups = direct = 0;
    controller = new AbortController();
    return executeClabPrompt({
      session: { cwd: path.join(dir, 'project'), config: { ...saved, permission: 'plan' } },
      promptBlocks: [{ type: 'text', text: 'sample' }], signal: controller.signal,
      onUpdate() {}, requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
  };
  frames = [note, done];
  await send();
  assert.deepEqual([groups, direct], [1, 1]);
  assert.equal(request.permissionMode, 'plan');
  assert.equal(request.agentId, 'codex');
  for (const events of [
    [note], [done, note], [note, { type: 'done', teamCompleted: true }],
    [note, { ...done, pendingHumanReview: true }], [{ type: 'run_start', runId: 'r' }, note, done],
    [{ type: 'block_open', block: { type: 'tool', id: 'tool', name: 'Read' } }, note, done],
    [{ type: 'permission_request', requestId: 'p' }, note, done],
    [{ type: 'block_open', block: { type: 'text', id: 'id', text: 'result' } }, note, done],
    [{ type: 'group_note', text: 'unrelated' }, done],
  ]) {
    frames = events;
    await send();
    assert.deepEqual([groups, direct], [1, 0]);
  }
  frames = [note, done];
  cancel = true;
  assert.equal((await send()).stopReason, 'cancelled');
  assert.deepEqual([groups, direct], [1, 0]);
  cancel = false;
  fail = true;
  await assert.rejects(send(), /disconnected/);
  assert.deepEqual([groups, direct], [1, 0]);
  fail = false;
  noReady = true;
  await send();
  assert.deepEqual([groups, direct], [0, 1]);
  assert.equal(request.agentId, 'codex');
  assert.equal(request.permissionMode, 'plan');
});
