import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { confined, digest, Fault, requireThat } from '@rho-workspace/plugin-contracts';
import { DocxState, docxLimits } from './docx-state.js';
import type { Project } from './state.js';

const script = fileURLToPath(new URL('../scripts/convert-word-copy.ps1', import.meta.url));
const exists = (file: string) => fs.lstat(file).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});

async function source(project: Project, relative: string) {
  requireThat(!project.root.startsWith('\\\\') && await fs.realpath(project.root) === project.root, 'scope', 'Choose a local project folder.');
  const file = await confined(project.root, relative);
  const info = await fs.lstat(file);
  requireThat(info.isFile() && await fs.realpath(file) === file, 'scope', 'Select a regular project file, not a link.');
  requireThat(info.size <= docxLimits.maxArchiveBytes, 'limit', 'The Word document exceeds 64 MiB.');
  // The private working copy must not discard a downloaded file's trust marker.
  if (process.platform === 'win32') requireThat(!await exists(file + ':Zone.Identifier'), 'scope', 'Review downloaded files in Word first.');
  const bytes = await fs.readFile(file);
  requireThat(bytes.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1', 'invalid', 'Expected a Word 97–2003 binary DOC file.');
  return bytes;
}

async function powerShell() {
  const candidates = [
    ...(process.env.RHO_PWSH ? [process.env.RHO_PWSH] : []),
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, 'pwsh.exe')),
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Program Files (x86)\\PowerShell\\7\\pwsh.exe',
    path.join(homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'native', 'powershell', 'pwsh.exe'),
  ];
  for (const file of candidates) {
    if (path.isAbsolute(file) && path.basename(file).toLowerCase() === 'pwsh.exe' && await fs.stat(file).then(s => s.isFile(), () => false)) return file;
  }
  throw new Fault('unavailable', 'Install PowerShell 7 or set RHO_PWSH to the full path to pwsh.exe.');
}

// The slow, explicitly requested Word operation runs outside the project writer.
// Word sees only an isolated copy; publication rechecks the original under the writer.
export async function prepareWordCopy(project: Project, relative: string) {
  requireThat(relative.length <= 1018 && !relative.startsWith('@') && !/[\\:\u0000-\u001f]/.test(relative) &&
    relative.split('/').every(part => part && !/[. ]$/.test(part) && !/^(\.rho|\.git)$/i.test(part)),
  'scope', 'Select a DOC inside the project, not an attached or external folder.');
  requireThat(/\.doc$/i.test(relative), 'invalid', 'Choose a legacy .doc file.');
  const output = relative.slice(0, -4) + '.rho.docx';
  const original = await source(project, relative);
  const expected = digest(original);
  requireThat(!await exists(await confined(project.root, output, true)), 'conflict', 'The DOCX copy already exists. Open it or rename it first.');
  requireThat(process.platform === 'win32', 'unavailable', 'Converting DOC requires Windows desktop Word and PowerShell 7.');
  const pwsh = await powerShell();
  const scratch = await fs.realpath(tmpdir());
  const dir = await fs.mkdtemp(path.join(scratch, 'rho-word-copy-'));
  requireThat(path.dirname(dir) === scratch && await fs.realpath(dir) === dir, 'scope', 'Unexpected Word staging directory.');
  const staged = path.join(dir, 'draft.doc');
  let converted: Uint8Array;
  try {
    await fs.writeFile(staged, original, { flag: 'wx', mode: 0o600 });
    try {
      await promisify(execFile)(pwsh, ['-NoProfile', '-NonInteractive', '-STA', '-File', script, '-Path', staged],
        { cwd: dir, timeout: 90000, windowsHide: true, maxBuffer: 65536 });
    } catch {
      throw new Fault('unavailable', 'Word could not convert this document. Check desktop Word and PowerShell 7, or use Save As in Word. Macro-enabled and protected files need manual review.');
    }
    converted = (await new DocxState().read({ ...project, root: dir }, 'draft.rho.docx')).bytes;
  } finally {
    if (await fs.realpath(dir) === dir) await fs.rm(dir, { force: true, recursive: true, maxRetries: 3 });
  }
  return async () => {
    requireThat(digest(await source(project, relative)) === expected, 'stale', 'The DOC changed during conversion. Review it and try again.');
    const destination = await confined(project.root, output, true);
    const temporary = path.join(path.dirname(destination), '.rho-word-' + randomUUID() + '.tmp');
    // Publishing a hard link fails rather than replacing an existing file.
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      try { await handle.writeFile(converted); await handle.sync(); } finally { await handle.close(); }
      await fs.link(temporary, destination).catch(error => {
        if (error.code === 'EEXIST') throw new Fault('conflict', 'The DOCX copy already exists. Open it or rename it first.');
        throw error;
      });
    } finally { await fs.unlink(temporary); }
    return { path: output };
  };
}
