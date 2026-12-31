#!/usr/bin/env node
/**
 * Detached background runner for standalone Deep Research (`deep-research`)
 * — requires ZERO external Clab.exe.
 *
 * Usage: node bin/research-runner.mjs <sessionId>
 */

import { executeStandaloneResearchPipeline } from '../lib/standalone-research.mjs';

const sessionId = process.argv[2];
if (!sessionId) process.exit(1);

executeStandaloneResearchPipeline(sessionId).catch(() => process.exit(1));
