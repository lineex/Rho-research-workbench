import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import { atomicBytes, Fault, requireThat } from '@rho-workspace/plugin-contracts';
import type { WebdavStatus } from './browser.js';
import type { State } from './state.js';
import { readConfig, Remote, type DavConfig } from './webdav-remote.js';
import { managed, restoreSnapshot, uploadSnapshot } from './webdav-snapshot.js';

// The whole profile, including the destination and the automatic-sync policy, is
// protected as a single unit. No secrets in program arguments, logs or browser storage.
const persistent = process.platform === 'win32';
async function dpapi(value: Buffer, action: 'Protect' | 'Unprotect'): Promise<Buffer> {
  const program = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const code = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security;` +
    `$data=[Convert]::FromBase64String([Console]::In.ReadToEnd());` +
    `[Console]::Write([Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::${action}($data,$null,'CurrentUser')))`;
  return new Promise((resolve, reject) => {
    const child = spawn(program, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', code],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: 15000 });
    const fail = () => reject(new Fault('storage', 'Windows could not protect or unlock this WebDAV profile. Re-enter settings under the same Windows account.'));
    let output = '';
    child.stdout.on('data', chunk => { output += chunk.toString('ascii'); });
    child.on('error', fail); child.stdin.on('error', fail);
    child.on('close', status => status === 0 && output ? resolve(Buffer.from(output, 'base64')) : fail());
    child.stdin.end(value.toString('base64'));
  });
}

export class WebdavSync {
  private config?: DavConfig;
  private last?: WebdavStatus['last'];
  private error?: string;
  private busy = '';
  private timer?: NodeJS.Timeout;
  private abort = new AbortController();
  private running?: Promise<WebdavStatus>;
  constructor(private state: State) {}
  private get file() { return path.join(this.state.directory, 'webdav.dpapi'); }
  async start() {
    if (!persistent) return;
    try {
      const data = await fs.readFile(this.file);
      const saved = JSON.parse((await dpapi(data, 'Unprotect')).toString());
      requireThat(saved.root === this.state.root && saved.state === this.state.directory, 'scope', 'The workspace changed. Confirm WebDAV settings again.');
      this.config = readConfig(saved.config); this.last = saved.last;
      this.schedule();
    } catch (e: any) {
      if (e?.code !== 'ENOENT') this.error = e instanceof Fault ? e.message : 'Check saved WebDAV settings.';
    }
  }
  private async persist(config: DavConfig, last?: WebdavStatus['last']) {
    if (!persistent) return;
    const data = Buffer.from(JSON.stringify({ root: this.state.root, state: this.state.directory, config, last }));
    await atomicBytes(this.file, await dpapi(data, 'Protect'));
  }
  private schedule() {
    clearInterval(this.timer);
    if (this.config?.intervalMinutes) {
      this.timer = setInterval(() => {
        if (!this.busy && !this.abort.signal.aborted) void this.run('sync', {}).catch(() => { /* status holds the error */ });
      }, this.config.intervalMinutes * 60_000).unref();
    }
  }
  private status(): WebdavStatus {
    const scope = this.state.projects.map(p => ({ id: p.id, name: p.name || path.basename(p.root), external: !managed(this.state, p) }));
    const projects = scope.filter(p => !p.external).length;
    return { configured: !!this.config, url: this.config?.url ?? '', username: this.config?.username ?? '',
      intervalMinutes: this.config?.intervalMinutes ?? 0, includeExternal: this.config?.includeExternal ?? false,
      hasPassword: !!this.config?.password, persistent, root: this.state.root, projects, external: scope.length - projects, scope,
      busy: this.busy, last: this.last, error: this.error };
  }
  async run(action: string, body: Record<string, unknown>) {
    if (action === 'status') return this.status();
    requireThat(!this.busy && !this.abort.signal.aborted, 'conflict', 'A WebDAV operation is already running or Rho is closing.');
    this.busy = action; this.error = undefined;
    this.running = this.perform(action, body);
    try { return await this.running; }
    catch (e) {
      const fault = e instanceof Fault ? e : new Fault('storage', 'WebDAV did not finish. Check local files, free space, and whether another program is writing.');
      this.error = fault.message; throw fault;
    } finally { this.busy = ''; this.running = undefined; }
  }
  private async perform(action: string, body: Record<string, unknown>): Promise<WebdavStatus> {
    const signal = this.abort.signal;
    let versions: WebdavStatus['versions'];
    if (action === 'forget') {
      if (persistent) await fs.rm(this.file, { force: true });
      this.config = undefined; this.last = undefined; this.schedule();
    } else if (action === 'save' || action === 'test') {
      const config = readConfig(body, this.config);
      await Remote.connect(config, signal, true);
      if (action === 'save') {
        const last = this.config?.url === config.url && this.config.username === config.username &&
          this.config.includeExternal === config.includeExternal ? this.last : undefined;
        await this.persist(config, last);
        this.config = config; this.last = last; this.schedule();
      }
    } else {
      requireThat(['preview', 'restore', 'sync'].includes(action), 'invalid', 'Unknown WebDAV operation.');
      requireThat(this.config, 'invalid', 'Save WebDAV settings before syncing.');
      const remote = await Remote.connect(this.config, signal, action === 'sync');
      if (action !== 'preview') {
        const report = action === 'sync' ? await uploadSnapshot(this.state, remote, this.config.includeExternal, signal)
          : await restoreSnapshot(this.state, remote, String(body.id), signal);
        this.last = { action, at: new Date().toISOString(), ...report };
        await this.persist(this.config, this.last);
      }
      if (action === 'preview') versions = remote.versions.slice(0, 100);
    }
    return { ...this.status(), busy: '', versions };
  }
  async close() {
    clearInterval(this.timer); this.abort.abort();
    await this.running?.catch(() => {});
    clearInterval(this.timer); this.config = undefined;
  }
}
