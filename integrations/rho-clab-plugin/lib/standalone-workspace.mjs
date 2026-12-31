/**
 * Native Standalone Workspace Inspectors (`task-board`, `attention`, `verify-commands`)
 * for `lineex.clab` v3.0 — ensures all 13/13 `workspace-inspect` views work natively
 * with ZERO external Clab Desktop process.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { listBatches } from './batch-store.mjs';
import { pluginConfigDir } from './config.mjs';
import { listTeamRuns } from './team-chat.mjs';
import { listStandaloneSessions } from './standalone-orchestrator.mjs';

async function readJsonSafe(file, fallback = null) {
  try {
    return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

export async function getStandaloneTaskBoard({ projectRoot = null, env = process.env } = {}) {
  const [teamRuns, batches] = await Promise.all([
    listTeamRuns({ projectRoot, limit: 25 }).catch(() => []),
    listBatches({ projectRoot, limit: 25 }).catch(() => []),
  ]);

  // Also scan standalone-research runs if present
  const researchDir = path.join(pluginConfigDir(env), 'standalone-research');
  const researchRuns = [];
  try {
    const names = (await fs.readdir(researchDir)).filter(n => n.endsWith('.json'));
    for (const n of names) {
      const r = await readJsonSafe(path.join(researchDir, n), null);
      if (r?.sessionId) {
        researchRuns.push({
          id: r.sessionId,
          kind: 'deep-research',
          title: r.title || r.prompt?.slice(0, 60) || r.sessionId,
          status: r.status || 'unknown',
          phase: r.currentPhase || null,
          agents: r.members || [],
          evidenceCount: r.evidenceLedger?.length || 0,
          updatedAt: r.updatedAt || r.createdAt || null,
        });
      }
    }
  } catch {}

  const items = [
    ...teamRuns.map(t => ({
      id: t.teamRunId,
      sessionId: t.sessionId,
      kind: 'team-chat',
      mode: t.orchestration,
      title: t.prompt?.slice(0, 72) || t.teamRunId,
      status: t.status,
      agents: t.members || [],
      turnCount: t.turnCount || 0,
      engine: t.engine || 'standalone',
      updatedAt: t.updatedAt || t.createdAt || null,
    })),
    ...researchRuns,
    ...batches.map(b => ({
      id: b.batchId,
      kind: 'batch',
      mode: b.mode,
      title: b.title || b.batchId,
      status: (b.tasks || []).some(t => t.state === 'submitted' || t.state === 'working')
        ? 'running'
        : (b.tasks || []).some(t => t.state === 'failed')
          ? 'failed'
          : 'completed',
      agents: (b.tasks || []).map(t => t.agentId),
      taskCount: b.tasks?.length || 0,
      engine: b.engine || 'standalone',
      updatedAt: b.updatedAt || b.createdAt || null,
    })),
  ];

  items.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const running = items.filter(i => i.status === 'running' || i.status === 'starting');
  return {
    engine: 'standalone',
    counts: {
      total: items.length,
      running: running.length,
      completed: items.filter(i => i.status === 'completed').length,
      failed: items.filter(i => i.status === 'failed' || i.status === 'error').length,
      stopped: items.filter(i => i.status === 'stopped').length,
    },
    active: running,
    items: items.slice(0, 40),
  };
}

export async function getStandaloneAttention({ projectRoot = null, localAcp = null, env = process.env } = {}) {
  const alerts = [];
  const [teamRuns, sessionsRes] = await Promise.all([
    listTeamRuns({ projectRoot, limit: 30 }).catch(() => []),
    listStandaloneSessions({ projectRoot, projectOnly: false, limit: 30, env }).catch(() => ({ sessions: [] })),
  ]);

  for (const t of teamRuns) {
    if (t.status === 'error' || t.status === 'stopped') {
      alerts.push({
        id: `att-${t.teamRunId}`,
        severity: t.status === 'error' ? 'warning' : 'info',
        kind: 'recoverable-team',
        title: `团队会话中断：${t.orchestration} (${t.teamRunId})`,
        detail: t.error || '可调用 team-chat(action="recovery") 从上次断点恢复。',
        teamRunId: t.teamRunId,
        sessionId: t.sessionId,
        updatedAt: t.updatedAt,
      });
    }
  }

  for (const s of sessionsRes.sessions || []) {
    if (s.openQuestionsCount > 0) {
      alerts.push({
        id: `att-q-${s.id}`,
        severity: 'info',
        kind: 'open-questions',
        title: `黑板有 ${s.openQuestionsCount} 项未决问题：${s.title}`,
        detail: '可使用 workspace-inspect(kind="blackboard") 审阅并通过 blackboard-manage 钉选决策或归档。',
        sessionId: s.id,
        updatedAt: s.updatedAt,
      });
    }
  }

  if (localAcp && localAcp.readyCount < 2) {
    alerts.push({
      id: 'att-low-agents',
      severity: 'warning',
      kind: 'runtime-capacity',
      title: `当前仅发现 ${localAcp.readyCount} 个本机 ACP Agent`,
      detail: '建议安装至少 2 家不同厂商的 CLI（如 Codex + DeepSeek Harness / Antigravity / Gemini）以获得真正的跨厂商互评效果。',
    });
  }

  return {
    engine: 'standalone',
    count: alerts.length,
    items: alerts.slice(0, 30),
  };
}

export async function detectProjectVerifyCommands(projectRoot) {
  const root = path.resolve(projectRoot || process.cwd());
  const commands = [];

  // 1. Node.js / package.json
  const pkg = await readJsonSafe(path.join(root, 'package.json'), null);
  if (pkg?.scripts && typeof pkg.scripts === 'object') {
    for (const key of ['test', 'lint', 'typecheck', 'check', 'build']) {
      if (pkg.scripts[key]) {
        commands.push({
          id: `npm-${key}`,
          ecosystem: 'node',
          label: `npm run ${key}`,
          command: `npm run ${key}`,
          script: String(pkg.scripts[key]),
          readOnly: key !== 'build',
        });
      }
    }
  }

  // 2. Python / pytest / ruff / mypy
  for (const marker of ['pyproject.toml', 'pytest.ini', 'setup.cfg', 'requirements.txt']) {
    try {
      await fs.access(path.join(root, marker));
      commands.push({
        id: 'python-pytest',
        ecosystem: 'python',
        label: 'pytest',
        command: 'pytest -q',
        detectedFrom: marker,
        readOnly: true,
      });
      break;
    } catch {}
  }

  // 3. R package / Quarto / RMarkdown
  try {
    await fs.access(path.join(root, 'DESCRIPTION'));
    commands.push({
      id: 'r-testthat',
      ecosystem: 'r',
      label: 'R testthat / check',
      command: 'Rscript -e "devtools::test()"',
      detectedFrom: 'DESCRIPTION',
      readOnly: true,
    });
  } catch {}

  // 4. Rust / Cargo
  try {
    await fs.access(path.join(root, 'Cargo.toml'));
    commands.push({
      id: 'cargo-test',
      ecosystem: 'rust',
      label: 'cargo test',
      command: 'cargo test',
      detectedFrom: 'Cargo.toml',
      readOnly: true,
    });
  } catch {}

  // 5. Go
  try {
    await fs.access(path.join(root, 'go.mod'));
    commands.push({
      id: 'go-test',
      ecosystem: 'go',
      label: 'go test',
      command: 'go test ./...',
      detectedFrom: 'go.mod',
      readOnly: true,
    });
  } catch {}

  // 6. Git repository hygiene check
  try {
    await fs.access(path.join(root, '.git'));
    commands.push({
      id: 'git-status',
      ecosystem: 'git',
      label: 'git status',
      command: 'git status --short',
      detectedFrom: '.git',
      readOnly: true,
    });
  } catch {}

  return {
    engine: 'standalone',
    projectRoot: root,
    count: commands.length,
    commands,
  };
}
