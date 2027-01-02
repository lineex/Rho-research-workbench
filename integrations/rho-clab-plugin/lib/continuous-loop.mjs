/**
 * Codex-style Continuous Task Execution Engine (`持续任务模式`) for `lineex.clab`.
 *
 * Keeps executing multi-step tasks across bounded autonomous continuation cycles
 * until the task is genuinely completed (and optionally verified by an independent
 * read-only reviewer), blocked on a human decision, stalled, or cancelled by the user.
 *
 * All parsing and prompt-framing helpers are pure so they can be verified deterministically.
 */

export const CONTINUOUS_MODES = Object.freeze(['off', 'until-done', 'until-verified']);
export const DEFAULT_CONTINUOUS_MAX_CYCLES = 6;
export const MAX_CONTINUOUS_MAX_CYCLES = 12;

/**
 * Normalizes a continuous-mode preference, automatically promoting Codex's
 * `persistent` effort tier or explicit `/goal` / `/continuous` commands.
 */
export function normalizeContinuousMode(raw, { reasoningEffort = 'auto', permissionMode = 'default' } = {}) {
  const v = String(raw ?? '').trim().toLowerCase();
  let mode = 'off';
  if (v === 'until-verified' || v === 'verified' || v === 'verify') {
    mode = 'until-verified';
  } else if (v === 'until-done' || v === 'on' || v === 'true' || v === 'continuous' || v === 'persistent') {
    mode = 'until-done';
  } else if (v === 'off' || v === 'false' || v === 'single') {
    mode = 'off';
  }

  // Selecting Codex-style `persistent` effort automatically activates continuous execution.
  if (mode === 'off' && String(reasoningEffort || '').trim().toLowerCase() === 'persistent') {
    mode = permissionMode === 'autoReview' ? 'until-verified' : 'until-done';
  }
  // Combining continuous execution with autoReview upgrades to verified completion.
  if (mode === 'until-done' && permissionMode === 'autoReview') {
    mode = 'until-verified';
  }
  return mode;
}

export function resolveMaxContinuousCycles(override = null, env = process.env) {
  const candidate = override != null ? Number(override) : Number(env?.CLAB_CONTINUOUS_MAX_CYCLES ?? '');
  if (Number.isFinite(candidate) && candidate >= 1) {
    return Math.min(MAX_CONTINUOUS_MAX_CYCLES, Math.max(1, Math.floor(candidate)));
  }
  return DEFAULT_CONTINUOUS_MAX_CYCLES;
}

/**
 * Builds the Codex-style persistence protocol framing injected into each cycle.
 */
export function buildContinuousCyclePrompt({
  originalPrompt,
  cycle = 1,
  maxCycles = DEFAULT_CONTINUOUS_MAX_CYCLES,
  requireVerify = false,
  previousSummary = '',
  remainingItems = '',
  reviewIssues = '',
}) {
  const header = [
    `【持续任务模式（第 ${cycle}/${maxCycles} 阶段${requireVerify ? ' · 需通过自动审查验收' : ''}）】`,
    '请像持久化任务执行代理一样持续推进，直到彻底完成用户的全部目标（不要在给出计划或完成一半时提前停止）。',
    '- 直接执行必要的文件检查、修改、运行与自检，并给出基于真实结果的交付内容。',
    '- 仅在所有目标均已完成且关键结果已核实时标记 `complete`；若尚有未完成步骤请标记 `continue` 并写明具体剩余清单；若确需用户做业务/授权决策才标记 `blocked`。',
    '- 请在本轮回答末尾附上一行机器可读状态标签：',
    '  `<TASK_STATUS state="complete|continue|blocked" progress="一句进度摘要">下一步待办或阻塞说明</TASK_STATUS>`',
  ];

  const blocks = [header.join('\n')];
  if (cycle === 1) {
    blocks.push(`【总任务目标】\n${String(originalPrompt || '').trim()}`);
  } else {
    blocks.push(`【总任务目标】\n${String(originalPrompt || '').trim()}`);
    if (previousSummary) {
      blocks.push(`【前序阶段已完成进展】\n${previousSummary.slice(0, 3200)}`);
    }
    if (reviewIssues) {
      blocks.push(`【独立自动审查发现的待修缺陷（必须优先修复并验证）】\n${reviewIssues.slice(0, 2400)}`);
    } else if (remainingItems) {
      blocks.push(`【当前剩余未完成项（请立即承接推进）】\n${remainingItems.slice(0, 2000)}`);
    } else {
      blocks.push('【续跑指令】请核查前序阶段遗留的未完成部分，继续推进直到目标彻底达成。');
    }
  }
  return blocks.join('\n\n');
}

/**
 * Parses explicit `<TASK_STATUS ...>...</TASK_STATUS>` or falls back to
 * conservative textual heuristics to decide whether a cycle is complete,
 * needs continuation, or is blocked on human input.
 */
export function parseTaskStatus(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) {
    return { state: 'continue', progress: '本阶段无可见产出', next: '需要重新执行并交付可见结果', explicit: false };
  }

  // Match the LAST `<TASK_STATUS ...>...</TASK_STATUS>` or self-closing tag in the response.
  const tagMatches = [
    ...text.matchAll(/<TASK_STATUS\b([^>]*)>([\s\S]*?)<\/TASK_STATUS>/gi),
    ...text.matchAll(/<TASK_STATUS\b([^>]*)\/>/gi),
  ];
  if (tagMatches.length > 0) {
    const m = tagMatches[tagMatches.length - 1];
    const attrs = m[1] || '';
    const body = (m[2] || '').trim();
    const stateMatch = attrs.match(/\bstate\s*=\s*["']?(complete|completed|done|continue|in_progress|incomplete|blocked)["']?/i);
    const progMatch = attrs.match(/\bprogress\s*=\s*["']([^"']*)["']/i);
    const rawState = (stateMatch?.[1] || '').toLowerCase();
    const state =
      rawState === 'complete' || rawState === 'completed' || rawState === 'done'
        ? 'complete'
        : rawState === 'blocked'
          ? 'blocked'
          : 'continue';
    return {
      state,
      progress: (progMatch?.[1] || '').trim(),
      next: body.replace(/^next\s*:\s*/i, '').trim(),
      explicit: true,
    };
  }

  // JSON verdict fallback if agent emitted {"task_status":"complete|continue|blocked", ...}
  const jsonMatch = text.match(/\{\s*"(?:task_status|taskStatus|state)"\s*:\s*"(complete|completed|done|continue|blocked)"[^}]{0,400}\}/i);
  if (jsonMatch) {
    const rawState = jsonMatch[1].toLowerCase();
    const state = rawState === 'complete' || rawState === 'completed' || rawState === 'done'
      ? 'complete'
      : rawState === 'blocked'
        ? 'blocked'
        : 'continue';
    return { state, progress: '', next: '', explicit: true };
  }

  // Conservative heuristic fallback when agent omitted the status tag
  const tail = text.slice(-900);
  if (/(?:需要您确认|请您确认|等待用户|需要人工决定|无法继续.*权限|please confirm|awaiting your (?:input|decision|confirmation)|blocked on user)/i.test(tail)) {
    return { state: 'blocked', progress: '', next: tail.slice(-300), explicit: false };
  }
  const hasUncheckedBox = /(?:^|\n)\s*-\s*\[\s\]\s+\S/.test(tail);
  const saysUnfinished = /(?:尚未完成|还未完成|未全部完成|下一步将继续|接下来将继续|剩余待办|待继续执行|remaining (?:steps|tasks|work)|not yet complete|will continue in the next)/i.test(tail);
  if (hasUncheckedBox || saysUnfinished) {
    return { state: 'continue', progress: '', next: tail.slice(-400), explicit: false };
  }
  return { state: 'complete', progress: '', next: '', explicit: false };
}

/**
 * Parses a reviewer verdict (`pass` / `issues` / `rework` / `unverified`) from text.
 */
export function parseReviewVerdict(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return { verdict: 'unverified', summary: '审查未返回可见结论' };
  const matches = [...text.matchAll(/\{[^{}]*"verdict"\s*:\s*"(pass|issues|rework|fail|unverified)"[^{}]*\}/gi)];
  if (matches.length > 0) {
    const last = matches[matches.length - 1];
    try {
      const parsed = JSON.parse(last[0]);
      const v = String(parsed.verdict || 'unverified').toLowerCase();
      return {
        verdict: v === 'fail' ? 'issues' : v,
        summary: String(parsed.summary || (Array.isArray(parsed.issues) ? parsed.issues.join('；') : '') || '').trim(),
      };
    } catch {
      const v = last[1].toLowerCase();
      return { verdict: v === 'fail' ? 'issues' : v, summary: '' };
    }
  }
  if (/\b(?:rework|critical issue|blocker|failed verification)\b|需要返工|存在严重缺陷|验收未通过/i.test(text.slice(-800))) {
    return { verdict: 'issues', summary: text.slice(-400) };
  }
  if (/\bpass(?:ed)?\b|验收通过|审查通过|无重大缺陷/i.test(text.slice(-800))) {
    return { verdict: 'pass', summary: '' };
  }
  return { verdict: 'unverified', summary: '' };
}

function fingerprintProgress(text, next) {
  return `${String(text || '').trim().slice(-240)}|${String(next || '').trim().slice(0, 160)}`
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * Runs an autonomous Codex-style continuous task loop across bounded cycles,
 * with optional cross-vendor read-only verification (`requireVerify`),
 * stall guard (2 consecutive zero-progress cycles), and instant abort support.
 */
export async function runContinuousTaskLoop({
  originalPrompt,
  maxCycles = DEFAULT_CONTINUOUS_MAX_CYCLES,
  requireVerify = false,
  signal = null,
  executeCycle,
  verifyCycle = null,
  onProgress = null,
}) {
  const limit = Math.min(MAX_CONTINUOUS_MAX_CYCLES, Math.max(1, Math.floor(Number(maxCycles) || DEFAULT_CONTINUOUS_MAX_CYCLES)));
  const history = [];
  let previousSummary = '';
  let remainingItems = '';
  let reviewIssues = '';
  let lastFingerprint = '';
  let consecutiveStalls = 0;
  let finalReason = 'max-cycles';
  let verified = false;

  for (let cycle = 1; cycle <= limit; cycle += 1) {
    if (signal?.aborted) {
      finalReason = 'cancelled';
      break;
    }
    const cyclePrompt = buildContinuousCyclePrompt({
      originalPrompt,
      cycle,
      maxCycles: limit,
      requireVerify,
      previousSummary,
      remainingItems,
      reviewIssues,
    });
    onProgress?.({ type: 'cycle_start', cycle, maxCycles: limit, requireVerify });

    let res;
    try {
      res = await executeCycle({ cycle, maxCycles: limit, prompt: cyclePrompt, previousSummary, remainingItems, reviewIssues });
    } catch (err) {
      if (signal?.aborted) {
        finalReason = 'cancelled';
        break;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      history.push({ cycle, status: 'error', error: errMsg, text: '' });
      consecutiveStalls += 1;
      onProgress?.({ type: 'cycle_error', cycle, maxCycles: limit, error: errMsg, consecutiveStalls });
      if (consecutiveStalls >= 2 || cycle >= limit) {
        finalReason = 'stalled';
        break;
      }
      remainingItems = `上一阶段发生错误（${errMsg.slice(0, 240)}），请修正原因并继续完成原任务。`;
      continue;
    }

    const cycleText = String(res?.text ?? '').trim();
    const parsed = parseTaskStatus(cycleText);
    history.push({ cycle, status: parsed.state, text: cycleText, progress: parsed.progress, next: parsed.next });
    onProgress?.({ type: 'cycle_end', cycle, maxCycles: limit, parsed, textLength: cycleText.length });

    if (signal?.aborted) {
      finalReason = 'cancelled';
      break;
    }

    // Update rolling compact summary
    if (cycleText) {
      const compact = cycleText.replace(/<TASK_STATUS\b[\s\S]*?<\/TASK_STATUS>/gi, '').trim().slice(0, 1400);
      previousSummary = [previousSummary, `--- 阶段 ${cycle} ---\n${compact}`].filter(Boolean).join('\n\n').slice(-3200);
    }

    if (parsed.state === 'blocked') {
      finalReason = 'blocked';
      onProgress?.({ type: 'blocked', cycle, maxCycles: limit, detail: parsed.next || parsed.progress });
      break;
    }

    if (parsed.state === 'complete') {
      reviewIssues = '';
      if (requireVerify && typeof verifyCycle === 'function') {
        onProgress?.({ type: 'verify_start', cycle, maxCycles: limit });
        const reviewRes = await verifyCycle({ cycle, maxCycles: limit, summary: previousSummary, lastOutput: cycleText });
        if (signal?.aborted) {
          finalReason = 'cancelled';
          break;
        }
        const verdict = parseReviewVerdict(reviewRes?.text || '');
        onProgress?.({ type: 'verify_end', cycle, maxCycles: limit, verdict });
        if (verdict.verdict === 'pass' || verdict.verdict === 'unverified') {
          verified = verdict.verdict === 'pass';
          finalReason = verified ? 'verified' : 'complete';
          break;
        }
        // Review found issues — feed them back into the next cycle if budget remains!
        if (cycle >= limit) {
          finalReason = 'max-cycles';
          break;
        }
        reviewIssues = reviewRes?.text?.slice(0, 2200) || verdict.summary || '自动审查发现了待修复问题。';
        remainingItems = verdict.summary || '按自动审查意见逐项修复并重新自检。';
        consecutiveStalls = 0;
        continue;
      }
      finalReason = 'complete';
      break;
    }

    // state === 'continue': check stall guard before starting next cycle
    const fp = fingerprintProgress(cycleText, parsed.next);
    if (!cycleText || (fp && fp === lastFingerprint)) {
      consecutiveStalls += 1;
    } else {
      consecutiveStalls = 0;
      lastFingerprint = fp;
    }
    if (consecutiveStalls >= 2) {
      finalReason = 'stalled';
      onProgress?.({ type: 'stalled', cycle, maxCycles: limit });
      break;
    }
    reviewIssues = '';
    remainingItems = parsed.next || parsed.progress || '';
  }

  return {
    cyclesRun: history.length,
    maxCycles: limit,
    reason: finalReason,
    verified,
    history,
    summary: previousSummary,
  };
}
