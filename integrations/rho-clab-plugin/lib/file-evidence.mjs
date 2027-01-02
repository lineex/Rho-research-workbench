/**
 * Read-only Disk File-Evidence Verifier for Rho's Multi-Agent Execution Engine (`lineex.clab` v5.0).
 *
 * Independently checks whether claimed file writes/edits actually landed on disk,
 * distinguishing true disk reality from what an agent merely claimed in its transcript.
 * Strictly read-only: NEVER writes, modifies, or deletes any workspace file.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const TMP_ROOT = path.resolve(os.tmpdir()).toLowerCase().replace(/\\/g, '/');
const WRITE_TOOL_NAMES = new Set(['write', 'write_file', 'create_file', 'save_file', 'file_write']);
const EDIT_TOOL_NAMES = new Set(['edit', 'edit_file', 'multiedit', 'multi_edit', 'replace_file_content', 'patch_file', 'str_replace']);

export function isEphemeralPath(p, cwd = null) {
  const norm = path.resolve(String(p ?? '')).toLowerCase().replace(/\\/g, '/');
  if (cwd) {
    const rel = path.relative(path.resolve(cwd), path.resolve(String(p ?? ''))).replace(/\\/g, '/');
    const insideCwd = Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
    if (insideCwd) {
      return /(?:^|\/)(temp|tmp)\//.test(rel.toLowerCase());
    }
  }
  return norm.startsWith(TMP_ROOT) || /\/(temp|tmp)\//.test(norm);
}

function resolveTargetPath(raw, cwd) {
  if (!raw) return null;
  if (path.isAbsolute(raw)) return path.resolve(raw);
  if (!cwd) return null;
  return path.resolve(cwd, raw);
}

function displayPath(abs, cwd) {
  if (!cwd) return abs;
  const rel = path.relative(cwd, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return abs;
  return rel.replace(/\\/g, '/');
}

function fingerprint(content) {
  return String(content ?? '')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join('\n');
}

function judgeReplace(fileText, oldStr, newStr) {
  const hasNew = newStr.length > 0 && fileText.includes(newStr);
  const hasOld = oldStr.length > 0 && fileText.includes(oldStr);
  if (hasNew && !hasOld) return 'landed';
  if (!hasNew && hasOld) return 'not_landed';
  return 'ambiguous';
}

function judgeWrite(fileText, content) {
  const norm = s => String(s ?? '').replace(/\r\n/g, '\n');
  const a = norm(fileText);
  const b = norm(content);
  if (a === b) return 'landed';
  const fp = fingerprint(b);
  if (fp.length < 20) return 'ambiguous';
  return a.includes(fp) ? 'landed_then_modified' : 'not_landed';
}

function normalizeClaim(entry, idx) {
  if (!entry || typeof entry !== 'object') return null;
  // Support tool block shape ({ type: 'tool', id, name, input }) OR direct claim shape ({ path, kind, oldText, newText, content })
  if (entry.type === 'tool') {
    const toolName = String(entry.name ?? '').toLowerCase();
    if (!WRITE_TOOL_NAMES.has(toolName) && !EDIT_TOOL_NAMES.has(toolName)) return null;
    const input = entry.input && typeof entry.input === 'object' ? entry.input : {};
    const rawPath = String(input.file_path ?? input.path ?? input.filePath ?? input.target_file ?? '').trim();
    const isWrite = WRITE_TOOL_NAMES.has(toolName);
    const pairs = toolName === 'multiedit' || toolName === 'multi_edit'
      ? (Array.isArray(input.edits) ? input.edits : []).map(e => [
          String(e?.old_string ?? e?.old_str ?? e?.oldText ?? ''),
          String(e?.new_string ?? e?.new_str ?? e?.newText ?? ''),
        ])
      : [[
          String(input.old_string ?? input.old_str ?? input.oldText ?? ''),
          String(input.new_string ?? input.new_str ?? input.newText ?? ''),
        ]];
    return {
      id: String(entry.id || `claim-${idx + 1}`),
      toolName,
      kind: isWrite ? 'write' : 'edit',
      rawPath,
      content: String(input.content ?? input.text ?? input.file_text ?? ''),
      pairs,
    };
  }
  const rawPath = String(entry.path ?? entry.filePath ?? entry.file ?? '').trim();
  const kind = entry.kind === 'write' ? 'write' : entry.kind === 'exists' ? 'exists' : 'edit';
  const pairs = Array.isArray(entry.edits)
    ? entry.edits.map(e => [String(e?.oldText ?? e?.old_string ?? ''), String(e?.newText ?? e?.new_string ?? '')])
    : [[String(entry.oldText ?? entry.old_string ?? ''), String(entry.newText ?? entry.new_string ?? '')]];
  return {
    id: String(entry.id || `claim-${idx + 1}`),
    toolName: String(entry.toolName || kind),
    kind,
    rawPath,
    content: String(entry.content ?? ''),
    pairs,
  };
}

/**
 * Verifies claimed file changes against actual files on disk (read-only).
 */
export function verifyFileChanges(entries = [], cwd = null, referenceTimeMs = null) {
  const out = [];
  const list = Array.isArray(entries) ? entries : [];

  for (let i = 0; i < list.length; i += 1) {
    const claim = normalizeClaim(list[i], i);
    if (!claim) continue;
    const base = { id: claim.id, toolName: claim.toolName, laterModified: false };

    if (!claim.rawPath) {
      out.push({ ...base, file: '', display: '', verdict: 'skipped', reason: '缺少文件路径' });
      continue;
    }
    const abs = resolveTargetPath(claim.rawPath, cwd);
    if (!abs) {
      out.push({ ...base, file: claim.rawPath, display: claim.rawPath, verdict: 'skipped', reason: '缺少工作目录，无法解析相对路径' });
      continue;
    }
    const display = displayPath(abs, cwd);

    if (!fs.existsSync(abs)) {
      out.push({ ...base, file: abs, display, verdict: isEphemeralPath(abs, cwd) ? 'ephemeral' : 'missing' });
      continue;
    }

    let fileText;
    let mtimeMs;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) {
        out.push({ ...base, file: abs, display, verdict: 'skipped', reason: '目标不是普通文件' });
        continue;
      }
      if (st.size > MAX_FILE_BYTES) {
        out.push({ ...base, file: abs, display, verdict: 'skipped', reason: '文件超过 2 MB 上限，跳过比对' });
        continue;
      }
      mtimeMs = st.mtimeMs;
      fileText = fs.readFileSync(abs, 'utf8');
    } catch (err) {
      out.push({ ...base, file: abs, display, verdict: 'skipped', reason: `读取失败：${err instanceof Error ? err.message : String(err)}` });
      continue;
    }

    const laterModified = typeof referenceTimeMs === 'number' && Number.isFinite(referenceTimeMs) && mtimeMs > referenceTimeMs;
    const lines = fileText.length === 0 ? 0 : fileText.split('\n').length;

    let verdict;
    if (claim.kind === 'exists') {
      verdict = 'landed';
    } else if (claim.kind === 'write') {
      verdict = claim.content ? judgeWrite(fileText, claim.content) : 'ambiguous';
    } else {
      const nonEmptyPairs = claim.pairs.filter(([o, n]) => o.length > 0 || n.length > 0);
      if (nonEmptyPairs.length === 0) {
        verdict = 'ambiguous';
      } else {
        const verdicts = nonEmptyPairs.map(([o, n]) => judgeReplace(fileText, o, n));
        verdict = verdicts.includes('not_landed')
          ? 'not_landed'
          : verdicts.every(v => v === 'landed')
            ? 'landed'
            : 'ambiguous';
      }
    }

    out.push({ ...base, file: abs, display, verdict, laterModified, lines });
  }

  return out;
}

export function summarizeFileEvidence(items = []) {
  const list = Array.isArray(items) ? items : [];
  const landed = list.filter(i => i.verdict === 'landed' || i.verdict === 'landed_then_modified').length;
  const notLanded = list.filter(i => i.verdict === 'not_landed' || i.verdict === 'missing').length;
  const other = list.length - landed - notLanded;
  return {
    total: list.length,
    landed,
    notLanded,
    other,
    alarm: notLanded > 0 ? `${notLanded} 个文件声明已变更，但磁盘上未核对到对应内容` : null,
  };
}
