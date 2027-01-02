/**
 * Native Reproducible Local Experiment DAG Runner (`research-experiment.json`)
 * for Rho's Multi-Agent Execution Engine (`lineex.clab` v5.0).
 *
 * Features:
 * - Declarative DAG manifest (`data` inputs + `.R`/`.py` script `steps` + typed `table`/`figure` outputs)
 * - Strict relative project-scoped path safety + topological sort + cycle detection
 * - SHA-256 content-addressed artifact store (`blobs/<sha256>`) with dependency-aware
 *   incremental caching (`mode: "dependency"`) or full clean re-run (`mode: "full"`)
 * - Isolated per-step execution staging (`Rscript --vanilla` / `python -I`) + checkpoint resume
 * - Automatic 3,600-byte UTF-8 table excerpts and citable artifact IDs (`[[A-<ID>]]`)
 * - Detached background execution with bounded inline wait so heavy R/Python jobs never
 *   hit Rho's 30-second synchronous extension worker timeout.
 */

import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson, pluginConfigDir } from './config.mjs';
import { locateProgram } from './local-acp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXPERIMENT_RUNNER_BIN = path.resolve(HERE, '..', 'bin', 'experiment-runner.mjs');
const regQuery = promisify(execFile);

export const EXPERIMENT_MANIFEST_DEFAULT = 'research-experiment.json';
const ID_PATTERN = /^[a-z][a-z0-9_-]{0,39}$/;
const FILE_PATTERN = /^[^\\/:*?"<>|\x00-\x1f]+(?:\/[^\\/:*?"<>|\x00-\x1f]+)*$/;
const RESERVED_WIN_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const TABLE_EXTS = new Set(['.csv', '.tsv', '.json']);
const FIGURE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.svg', '.pdf']);
const MAX_MANIFEST_BYTES = 64_000;
const STEP_TIMEOUT_MS = 15 * 60_000;
const MAX_HISTORY = 12;

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function artifactCitationId(outputId) {
  return `A-${String(outputId ?? '').toUpperCase()}`;
}

export function experimentStoreDir(projectRoot, env = process.env, platform = process.platform) {
  const key = sha256(path.resolve(projectRoot || process.cwd()).toLowerCase()).slice(0, 16);
  return path.join(pluginConfigDir(env, platform), 'standalone-experiments', key);
}

export function experimentBlobPath(storeDir, version) {
  if (!/^[a-f0-9]{64}$/.test(String(version ?? ''))) {
    throw new Error('无效的实验产物 SHA-256 版本号。');
  }
  return path.join(storeDir, 'blobs', version);
}

function experimentStatePath(storeDir) {
  return path.join(storeDir, 'state.json');
}

function experimentRunPath(storeDir, runId) {
  const safe = String(runId ?? '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safe) throw new Error('无效的 experiment runId。');
  return path.join(storeDir, 'runs', `${safe}.json`);
}

function assertObject(value, label = '实验配置项') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label}必须是 JSON 对象。`);
  }
  return value;
}

function assertId(value, label = '实验 ID') {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new Error(`${label}必须以小写字母开头，仅含小写字母、数字、下划线或连字符（最长 40 字符）。`);
  }
  return value;
}

function assertRelPath(value, label = '实验路径') {
  if (typeof value !== 'string' || value.length > 220 || !FILE_PATTERN.test(value)) {
    throw new Error(`${label}须使用项目内的相对路径，目录用 / 分隔。`);
  }
  for (const part of value.split('/')) {
    if (part === '.' || part === '..' || /[. ]$/.test(part) || RESERVED_WIN_NAME.test(part)) {
      throw new Error(`${label}包含非法或保留路径段：${value}`);
    }
  }
  return value;
}

/**
 * Parses and topologically orders a `research-experiment.json` manifest string.
 */
export function parseExperimentManifest(text) {
  const config = assertObject(JSON.parse(String(text ?? '').replace(/^\uFEFF/, '')), '实验配置根节点');
  if (
    !Array.isArray(config.data)
    || config.data.length > 32
    || !Array.isArray(config.steps)
    || config.steps.length === 0
    || config.steps.length > 24
  ) {
    throw new Error('实验配置须声明 data（0–32 个）和 steps（1–24 个脚本步骤）。');
  }

  const data = config.data.map(item => {
    const entry = assertObject(item, 'data 条目');
    return { id: assertId(entry.id, '输入 ID'), path: assertRelPath(entry.path, '输入文件路径') };
  });

  const steps = config.steps.map(item => {
    const step = assertObject(item, 'step 条目');
    const stepId = assertId(step.id, '步骤 ID');
    const script = assertRelPath(step.script, `步骤 ${stepId} 脚本路径`);
    if (!/^\.(r|py)$/i.test(path.extname(script))) {
      throw new Error(`步骤 ${stepId} 仅支持 .R 或 .py 脚本：${script}`);
    }
    if (!Array.isArray(step.inputs) || step.inputs.length > 32) {
      throw new Error(`步骤 ${stepId} 须声明 inputs 数组（最多 32 项）。`);
    }
    if (!Array.isArray(step.outputs) || step.outputs.length === 0 || step.outputs.length > 8) {
      throw new Error(`步骤 ${stepId} 须声明 1–8 个 outputs。`);
    }
    const outputs = step.outputs.map(outItem => {
      const output = assertObject(outItem, `步骤 ${stepId} 输出条目`);
      const outId = assertId(output.id, `步骤 ${stepId} 输出 ID`);
      const outPath = assertRelPath(output.path, `步骤 ${stepId} 输出路径`);
      const ext = path.extname(outPath).toLowerCase();
      if (
        (output.kind === 'table' && TABLE_EXTS.has(ext))
        || (output.kind === 'figure' && FIGURE_EXTS.has(ext))
      ) {
        return { id: outId, path: outPath, kind: output.kind };
      }
      throw new Error(`步骤 ${stepId} 声明了不支持的输出类型或后缀：${outPath} (${output.kind})`);
    });
    const inputs = step.inputs.map(v => assertId(v, `步骤 ${stepId} 输入引用`));
    if (new Set(inputs).size !== inputs.length) {
      throw new Error(`步骤 ${stepId} 存在重复输入引用。`);
    }
    return { id: stepId, script, inputs, outputs };
  });

  const producers = new Map();
  const outputPaths = new Set();
  const stepIds = new Set();

  for (const input of data) {
    if (producers.has(input.id)) throw new Error(`实验输入 ID 重复：${input.id}`);
    producers.set(input.id, null);
  }
  for (const step of steps) {
    if (stepIds.has(step.id)) throw new Error(`实验步骤 ID 重复：${step.id}`);
    stepIds.add(step.id);
    for (const output of step.outputs) {
      if (producers.has(output.id) || outputPaths.has(output.path.toLowerCase())) {
        throw new Error(`实验输出 ID 或路径重复：${output.id} (${output.path})`);
      }
      producers.set(output.id, step);
      outputPaths.add(output.path.toLowerCase());
    }
  }

  // Topological sort + cycle detection
  const done = new Set();
  const visiting = new Set();
  const ordered = [];
  function visit(step) {
    if (done.has(step)) return;
    if (visiting.has(step)) throw new Error(`实验 DAG 中存在循环依赖：${step.id}`);
    visiting.add(step);
    for (const name of step.inputs) {
      const producer = producers.get(name);
      if (producer === undefined) throw new Error(`步骤 ${step.id} 引用的输入「${name}」未在 data 或上游 outputs 中声明。`);
      if (producer) visit(producer);
    }
    visiting.delete(step);
    done.add(step);
    ordered.push(step);
  }
  steps.forEach(visit);

  return { data, steps: ordered };
}

async function resolveProjectFile(rootReal, relPath) {
  const full = await fsp.realpath(path.resolve(rootReal, relPath));
  const rel = path.relative(rootReal, full);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`路径越界：实验仅允许访问项目目录内的文件（${relPath}）。`);
  }
  const st = await fsp.stat(full);
  if (!st.isFile()) throw new Error(`实验目标必须是普通文件：${relPath}`);
  return full;
}

async function hashFileSha256(filePath, signal = null) {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath, signal ? { signal } : undefined);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

function killPidTree(childOrPid) {
  const pid = typeof childOrPid === 'number' ? childOrPid : childOrPid?.pid;
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      const taskkillExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      spawn(taskkillExe, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref?.();
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {}
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function resolveScriptRuntime(scriptPath, env = process.env) {
  const isR = path.extname(scriptPath).toLowerCase() === '.r';
  const envName = isR ? 'RHO_RSCRIPT' : 'RHO_PYTHON';
  const compatEnv = isR ? 'CLAB_RSCRIPT' : 'CLAB_PYTHON';
  let executable = env[envName] || env[compatEnv] || locateProgram(isR ? 'Rscript' : 'python', env);
  if (!executable && !isR) {
    executable = locateProgram('python3', env);
  }
  if (!executable && isR && process.platform === 'win32') {
    for (const hive of ['HKCU', 'HKLM']) {
      const entry = await regQuery('reg.exe', ['query', `${hive}\\SOFTWARE\\R-core\\R`, '/v', 'InstallPath'], {
        windowsHide: true,
        timeout: 3000,
      }).catch(() => null);
      const installed = entry?.stdout?.match(/^\s*InstallPath\s+REG_SZ\s+(.+?)\s*$/m)?.[1];
      const candidate = installed && path.join(installed, 'bin', 'Rscript.exe');
      if (candidate && existsSync(candidate)) {
        executable = candidate;
        break;
      }
    }
  }
  if (!executable && isR && process.platform === 'win32' && env.ProgramFiles) {
    const rRoot = path.join(env.ProgramFiles, 'R');
    const versions = await fsp.readdir(rRoot).catch(() => []);
    const found = versions
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map(v => path.join(rRoot, v, 'bin', 'Rscript.exe'))
      .find(p => existsSync(p));
    if (found) executable = found;
  }
  if (!executable) {
    throw new Error(`未找到 ${isR ? 'Rscript' : 'Python'} 运行时；可通过环境变量 ${envName} 指定绝对路径。`);
  }
  const command = await fsp.realpath(executable);
  const info = await fsp.stat(command);
  if (!info.isFile()) throw new Error(`${envName} 必须指向有效的可执行文件。`);
  return {
    language: isR ? 'R' : 'Python',
    command,
    flags: isR ? ['--vanilla'] : ['-I'],
    version: [command, info.size, info.mtimeMs],
  };
}

function executeScriptStep(command, args, cwd, signal = null, timeoutMs = STEP_TIMEOUT_MS) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const cancellation = signal ? AbortSignal.any([signal, timeout]) : timeout;
  cancellation.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const onAbort = () => killPidTree(child);
    cancellation.addEventListener('abort', onAbort, { once: true });
    let spawnErr;
    let stderr = '';
    let stdout = '';
    child.stdout?.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-800); });
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-1000); });
    child.on('error', err => { spawnErr = err; });
    child.on('close', code => {
      cancellation.removeEventListener('abort', onAbort);
      if (signal?.aborted) reject(new Error('实验执行已取消。'));
      else if (timeout.aborted) reject(new Error(`分析脚本运行超过 ${Math.round(timeoutMs / 60000)} 分钟上限。`));
      else if (spawnErr) reject(spawnErr);
      else if (code !== 0) reject(new Error(`脚本退出码 ${code}${stderr.trim() ? `：${stderr.trim()}` : ''}`));
      else resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

async function readTableExcerpt(filePath) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(3600);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytesRead).toString('utf8').trim();
    if (!text || text.includes('\u0000')) {
      throw new Error('结果表输出必须包含非空 UTF-8 纯文本。');
    }
    return bytesRead === buf.length ? `${text}\n[仅展示表格前 3600 字节]` : text;
  } finally {
    await handle.close();
  }
}

async function readJsonSafe(filePath, fallback = null) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Loads the persisted experiment summary & history for a project.
 */
export async function getExperimentStatus(projectRoot, { runId = null, env = process.env } = {}) {
  const root = path.resolve(projectRoot || process.cwd());
  const storeDir = experimentStoreDir(root, env);
  const state = await readJsonSafe(experimentStatePath(storeDir), null);
  let activeRun = null;
  const targetRunId = runId || state?.activeRunId || null;
  if (targetRunId) {
    activeRun = await readJsonSafe(experimentRunPath(storeDir, targetRunId), null);
    if (activeRun && activeRun.status === 'running' && activeRun.runnerPid && !isPidAlive(activeRun.runnerPid)) {
      const recheck = await readJsonSafe(experimentRunPath(storeDir, targetRunId), null);
      if (recheck && recheck.status !== 'running') {
        activeRun = recheck;
      } else {
        activeRun.status = 'failed';
        activeRun.error = activeRun.error || '后台实验进程意外退出；可重新执行以从已完成步骤检查点断点续跑。';
        await atomicWriteJson(experimentRunPath(storeDir, targetRunId), activeRun).catch(() => {});
      }
    }
  }
  const manifestFull = path.join(root, state?.manifestPath || EXPERIMENT_MANIFEST_DEFAULT);
  return {
    engine: 'standalone-experiment',
    projectRoot: root,
    manifestPath: state?.manifestPath || EXPERIMENT_MANIFEST_DEFAULT,
    manifestExists: existsSync(manifestFull),
    latest: state?.latest || null,
    activeRun,
    checkpoint: state?.checkpoint || null,
    history: Array.isArray(state?.history) ? state.history : [],
  };
}

/**
 * Strictly read-only manifest & runtime validation before running an experiment DAG.
 */
export async function validateExperimentManifest(projectRoot, { manifestPath = EXPERIMENT_MANIFEST_DEFAULT, env = process.env } = {}) {
  const relManifest = assertRelPath(manifestPath || EXPERIMENT_MANIFEST_DEFAULT, 'manifestPath');
  const rootReal = await fsp.realpath(path.resolve(projectRoot || process.cwd()));
  const configFull = await resolveProjectFile(rootReal, relManifest);
  const st = await fsp.stat(configFull);
  if (st.size > MAX_MANIFEST_BYTES) throw new Error('实验配置文件大小不能超过 64 KB。');
  const raw = await fsp.readFile(configFull, 'utf8');
  const graph = parseExperimentManifest(raw);

  const missingFiles = [];
  for (const d of graph.data) {
    try { await resolveProjectFile(rootReal, d.path); } catch { missingFiles.push(d.path); }
  }
  for (const s of graph.steps) {
    try { await resolveProjectFile(rootReal, s.script); } catch { missingFiles.push(s.script); }
  }

  const runtimes = {};
  const runtimeErrors = [];
  const exts = [...new Set(graph.steps.map(s => path.extname(s.script).toLowerCase()))];
  for (const ext of exts) {
    const sample = graph.steps.find(s => path.extname(s.script).toLowerCase() === ext);
    try {
      const rt = await resolveScriptRuntime(sample.script, env);
      runtimes[rt.language] = { command: rt.command, flags: rt.flags };
    } catch (err) {
      runtimeErrors.push(err instanceof Error ? err.message : String(err));
    }
  }

  const storeDir = experimentStoreDir(rootReal, env);
  const prev = await readJsonSafe(experimentStatePath(storeDir), null);

  return {
    valid: missingFiles.length === 0 && runtimeErrors.length === 0,
    manifestPath: relManifest,
    manifestVersion: sha256(raw),
    dataCount: graph.data.length,
    stepCount: graph.steps.length,
    order: graph.steps.map(s => ({
      id: s.id,
      script: s.script,
      inputs: s.inputs,
      outputs: s.outputs.map(o => ({ ...o, citationId: artifactCitationId(o.id) })),
    })),
    missingFiles,
    runtimes,
    runtimeErrors,
    hasPreviousRun: Boolean(prev?.latest),
  };
}

/**
 * Core synchronous DAG execution (used directly by `bin/experiment-runner.mjs` & tests).
 */
export async function executeExperimentDag({
  projectRoot,
  manifestPath = EXPERIMENT_MANIFEST_DEFAULT,
  mode = 'dependency',
  syncOutputs = false,
  runId = null,
  signal = null,
  env = process.env,
  stepTimeoutMs = STEP_TIMEOUT_MS,
}) {
  const startedAll = Date.now();
  signal?.throwIfAborted?.();
  const effectiveMode = mode === 'full' ? 'full' : 'dependency';
  const relManifest = assertRelPath(manifestPath || EXPERIMENT_MANIFEST_DEFAULT, 'manifestPath');
  const rootReal = await fsp.realpath(path.resolve(projectRoot || process.cwd()));
  const storeDir = experimentStoreDir(rootReal, env);
  const stateFile = experimentStatePath(storeDir);

  const configFull = await resolveProjectFile(rootReal, relManifest);
  if ((await fsp.stat(configFull)).size > MAX_MANIFEST_BYTES) {
    throw new Error('实验配置文件大小不能超过 64 KB。');
  }
  const configBuf = await fsp.readFile(configFull);
  const graph = parseExperimentManifest(configBuf.toString('utf8'));

  await fsp.mkdir(path.join(storeDir, 'blobs'), { recursive: true });
  await fsp.mkdir(path.join(storeDir, 'runs'), { recursive: true });

  const prevState = await readJsonSafe(stateFile, { version: 1, history: [] });
  const previous = prevState?.latest || null;
  const savedCheckpoint = prevState?.checkpoint || null;

  const tempDir = await fsp.mkdtemp(path.join(storeDir, 'tmp-'));
  const saveProgress = async (checkpoint) => {
    const cur = (await readJsonSafe(stateFile, { version: 1, history: [] })) || { version: 1, history: [] };
    cur.manifestPath = relManifest;
    cur.checkpoint = checkpoint;
    if (runId) cur.activeRunId = runId;
    await atomicWriteJson(stateFile, cur);
    if (runId) {
      const rFile = experimentRunPath(storeDir, runId);
      const rData = await readJsonSafe(rFile, null);
      if (rData) {
        rData.currentStep = checkpoint.currentStep || null;
        rData.completedSteps = checkpoint.steps.length;
        rData.totalSteps = checkpoint.total;
        rData.updatedAt = new Date().toISOString();
        await atomicWriteJson(rFile, rData);
      }
    }
  };

  try {
    const inputs = new Map();
    const snapshots = new Map();

    const snapshotFile = async relName => {
      signal?.throwIfAborted?.();
      const prior = snapshots.get(relName);
      if (prior) return prior;
      const source = await resolveProjectFile(rootReal, relName);
      const location = path.join(tempDir, 'snapshots', String(snapshots.size), path.basename(relName));
      await fsp.mkdir(path.dirname(location), { recursive: true });
      await fsp.copyFile(source, location);
      const version = await hashFileSha256(location, signal);
      const entry = { path: location, version };
      snapshots.set(relName, entry);
      return entry;
    };

    const dataVersions = [];
    for (const input of graph.data) {
      const snap = await snapshotFile(input.path);
      inputs.set(input.id, { ...snap, name: input.path });
      dataVersions.push({ ...input, version: snap.version });
    }
    for (const step of graph.steps) {
      await snapshotFile(step.script);
    }

    const oldStepMap = new Map((previous?.steps || []).map(s => [s.id, s]));
    const plannedIds = new Set(graph.steps.map(s => s.id));
    const savedStepMap = new Map(
      (savedCheckpoint?.steps || []).filter(s => plannedIds.has(s.id)).map(s => [s.id, s]),
    );

    const runtimes = new Map();
    const completedSteps = [];

    for (const step of graph.steps) {
      signal?.throwIfAborted?.();
      const scriptSnap = snapshots.get(step.script);
      const ext = path.extname(step.script).toLowerCase();
      const engine = runtimes.get(ext) ?? await resolveScriptRuntime(step.script, env);
      runtimes.set(ext, engine);

      const inputVersions = Object.fromEntries(step.inputs.map(id => [id, inputs.get(id).version]));
      const signature = sha256(JSON.stringify([
        step,
        scriptSnap.version,
        engine.version,
        step.inputs.map(id => [inputs.get(id).name, inputVersions[id]]),
      ]));

      const resumeHit = savedStepMap.get(step.id);
      const prior = resumeHit?.signature === signature
        ? resumeHit
        : (effectiveMode === 'dependency' ? oldStepMap.get(step.id) : null);

      const isCached = Boolean(
        prior?.signature === signature
        && (await Promise.all(
          (prior.outputs || []).map(out =>
            hashFileSha256(experimentBlobPath(storeDir, out.version), signal)
              .then(h => h === out.version)
              .catch(() => false),
          ),
        )).every(Boolean),
      );

      let outputs;
      let stepMs = 0;
      if (isCached) {
        outputs = prior.outputs;
      } else {
        savedStepMap.delete(step.id);
        await saveProgress({ total: graph.steps.length, steps: [...savedStepMap.values()], currentStep: step.id });
        const stepStart = Date.now();
        const runDir = path.join(tempDir, 'steps', step.id);
        const args = [];
        for (const inId of step.inputs) {
          const input = inputs.get(inId);
          const target = path.join(runDir, 'inputs', inId, path.basename(input.name));
          await fsp.mkdir(path.dirname(target), { recursive: true });
          await fsp.copyFile(input.path, target);
          if (await hashFileSha256(target, signal) !== input.version) {
            throw new Error(`输入文件版本校验失败：${inId}`);
          }
          args.push(target);
        }
        const outAbsPaths = step.outputs.map(out => path.join(runDir, 'outputs', out.path));
        for (const p of outAbsPaths) await fsp.mkdir(path.dirname(p), { recursive: true });
        const stagedScript = path.join(runDir, path.basename(step.script));
        await fsp.copyFile(scriptSnap.path, stagedScript);

        try {
          await executeScriptStep(engine.command, [...engine.flags, stagedScript, ...args, ...outAbsPaths], runDir, signal, stepTimeoutMs);
          outputs = [];
          for (const out of step.outputs) {
            const produced = await resolveProjectFile(runDir, `outputs/${out.path}`);
            const outStat = await fsp.stat(produced);
            if (outStat.size === 0) throw new Error(`步骤输出为空文件：${out.path}`);
            const version = await hashFileSha256(produced, signal);
            const excerpt = out.kind === 'table' ? await readTableExcerpt(produced) : undefined;
            const blobDest = experimentBlobPath(storeDir, version);
            if (!existsSync(blobDest)) {
              await fsp.copyFile(produced, blobDest);
            }
            outputs.push({
              ...out,
              citationId: artifactCitationId(out.id),
              version,
              sizeBytes: outStat.size,
              ...(excerpt !== undefined ? { excerpt } : {}),
            });
          }
        } catch (err) {
          throw new Error(`步骤 ${step.id} 失败 · ${err instanceof Error ? err.message : String(err)}`);
        }
        stepMs = Date.now() - stepStart;
      }

      // Optional explicit export of verified outputs to declared relative paths under projectRoot
      if (syncOutputs) {
        for (const out of outputs) {
          const dest = path.resolve(rootReal, out.path);
          const rel = path.relative(rootReal, dest);
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new Error(`禁止导出到项目目录之外：${out.path}`);
          }
          await fsp.mkdir(path.dirname(dest), { recursive: true });
          await fsp.copyFile(experimentBlobPath(storeDir, out.version), dest);
        }
      }

      for (const out of outputs) {
        inputs.set(out.id, { path: experimentBlobPath(storeDir, out.version), name: out.path, version: out.version });
      }
      const stepRecord = {
        id: step.id,
        script: step.script,
        scriptVersion: scriptSnap.version,
        language: engine.language,
        signature,
        inputs: inputVersions,
        outputs,
        ran: !isCached,
        cached: isCached,
        ms: stepMs,
      };
      completedSteps.push(stepRecord);
      savedStepMap.set(step.id, stepRecord);
      await saveProgress({ total: graph.steps.length, steps: [...savedStepMap.values()], currentStep: null });
    }

    const totalMs = Date.now() - startedAll;
    const ranCount = completedSteps.filter(s => s.ran).length;
    const cachedCount = completedSteps.filter(s => s.cached).length;
    const result = {
      runId: runId || `exp-${randomUUID().slice(0, 8)}`,
      engine: 'standalone-experiment',
      mode: effectiveMode,
      manifestPath: relManifest,
      manifestVersion: sha256(configBuf),
      syncOutputs: Boolean(syncOutputs),
      status: 'completed',
      data: dataVersions,
      steps: completedSteps,
      summary: {
        totalSteps: completedSteps.length,
        ranSteps: ranCount,
        cachedSteps: cachedCount,
        artifactCount: completedSteps.reduce((n, s) => n + s.outputs.length, 0),
        durationMs: totalMs,
      },
      artifacts: completedSteps.flatMap(s =>
        s.outputs.map(o => ({
          id: o.id,
          citationId: o.citationId || artifactCitationId(o.id),
          stepId: s.id,
          path: o.path,
          kind: o.kind,
          version: o.version,
          cached: s.cached,
          ...(o.excerpt ? { excerpt: o.excerpt } : {}),
        })),
      ),
      completedAt: new Date().toISOString(),
    };

    const nextHistory = [
      {
        runId: result.runId,
        mode: effectiveMode,
        status: 'completed',
        ranSteps: ranCount,
        cachedSteps: cachedCount,
        artifactCount: result.summary.artifactCount,
        durationMs: totalMs,
        completedAt: result.completedAt,
      },
      ...(Array.isArray(prevState?.history) ? prevState.history : []),
    ].slice(0, MAX_HISTORY);

    await atomicWriteJson(stateFile, {
      version: 1,
      manifestPath: relManifest,
      activeRunId: null,
      latest: result,
      checkpoint: null,
      history: nextHistory,
      updatedAt: result.completedAt,
    });

    if (runId) {
      await atomicWriteJson(experimentRunPath(storeDir, runId), {
        ...result,
        runnerPid: null,
      });
    }

    return result;
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }).catch(() => {});
  }
}

/**
 * Starts an experiment DAG in a detached background runner and waits up to `waitMs`
 * (default 18s) so quick experiments finish inline while heavy R/Python jobs keep
 * running safely in the background without hitting Rho's 30s timeout.
 */
export async function launchExperimentDag({
  projectRoot,
  manifestPath = EXPERIMENT_MANIFEST_DEFAULT,
  mode = 'dependency',
  syncOutputs = false,
  waitMs = 18000,
  env = process.env,
}) {
  const root = path.resolve(projectRoot || process.cwd());
  const validation = await validateExperimentManifest(root, { manifestPath, env });
  if (!validation.valid) {
    const reasons = [
      ...(validation.missingFiles.length ? [`缺失文件：${validation.missingFiles.join('、')}`] : []),
      ...validation.runtimeErrors,
    ].join('；');
    throw new Error(`实验 DAG 校验未通过：${reasons}`);
  }

  const storeDir = experimentStoreDir(root, env);
  await fsp.mkdir(path.join(storeDir, 'runs'), { recursive: true });
  const runId = `exp-${randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  const initialRun = {
    runId,
    engine: 'standalone-experiment',
    projectRoot: root,
    manifestPath: validation.manifestPath,
    mode: mode === 'full' ? 'full' : 'dependency',
    syncOutputs: Boolean(syncOutputs),
    status: 'running',
    totalSteps: validation.stepCount,
    completedSteps: 0,
    currentStep: validation.order[0]?.id || null,
    runnerPid: null,
    error: null,
    startedAt: now,
    updatedAt: now,
  };
  await atomicWriteJson(experimentRunPath(storeDir, runId), initialRun);

  const child = spawn(
    process.execPath,
    [EXPERIMENT_RUNNER_BIN, root, runId, validation.manifestPath, initialRun.mode, syncOutputs ? '1' : '0'],
    {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...env },
    },
  );
  child.unref();

  initialRun.runnerPid = child.pid || null;
  await atomicWriteJson(experimentRunPath(storeDir, runId), initialRun);

  const cap = Math.min(22000, Math.max(500, Number(waitMs) || 18000));
  const deadline = Date.now() + cap;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 250));
    const current = await readJsonSafe(experimentRunPath(storeDir, runId), null);
    if (current && ['completed', 'failed'].includes(current.status)) {
      if (current.status === 'failed') {
        throw new Error(current.error || '实验 DAG 执行失败。');
      }
      return current;
    }
  }

  const latestRun = await readJsonSafe(experimentRunPath(storeDir, runId), initialRun);
  return {
    ...latestRun,
    note: `实验 DAG（${runId}）正在后台继续运行（已完成 ${latestRun.completedSteps || 0}/${latestRun.totalSteps} 步）。请调用 experiment-run(action="status", runId="${runId}") 或 workspace-inspect(kind="experiments") 查询进度。`,
  };
}
