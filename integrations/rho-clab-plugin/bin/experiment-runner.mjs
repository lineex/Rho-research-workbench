#!/usr/bin/env node
/**
 * Detached background runner for reproducible local experiment DAG execution
 * (`research-experiment.json`). Writes final status/error atomically so Rho's
 * 30-second worker timeout never truncates heavy R/Python analyses.
 *
 * Usage: node bin/experiment-runner.mjs <projectRoot> <runId> <manifestPath> <mode> <syncOutputs 0|1>
 */

import path from 'node:path';
import { atomicWriteJson } from '../lib/config.mjs';
import { executeExperimentDag, experimentStoreDir } from '../lib/standalone-experiment.mjs';

const [projectRoot, runId, manifestPath = 'research-experiment.json', mode = 'dependency', syncFlag = '0'] = process.argv.slice(2);
if (!projectRoot || !runId) process.exit(1);

async function main() {
  try {
    await executeExperimentDag({
      projectRoot,
      manifestPath,
      mode,
      syncOutputs: syncFlag === '1',
      runId,
    });
  } catch (err) {
    const storeDir = experimentStoreDir(projectRoot);
    const runFile = path.join(storeDir, 'runs', `${String(runId).replace(/[^a-zA-Z0-9._-]/g, '')}.json`);
    await atomicWriteJson(runFile, {
      runId,
      engine: 'standalone-experiment',
      projectRoot: path.resolve(projectRoot),
      manifestPath,
      mode,
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
      runnerPid: null,
      updatedAt: new Date().toISOString(),
    }).catch(() => {});
    process.exit(1);
  }
}

main().catch(() => process.exit(1));
