import { useEffect, useRef, useState } from 'react';
import { BrowserApiError, type BrowserClient, type WebdavAction, type WebdavStatus } from '../src/browser.js';
import { useLanguage } from './i18n/index.js';
import { uiText } from './i18n/messages.js';
import { Icon } from './icons.js';
import './webdav.css';

type Snapshot = NonNullable<WebdavStatus['versions']>[number];
type Confirm = { action: 'sync' } | { action: 'forget' } | { action: 'restore'; version: Snapshot };

function size(bytes: number) {
  const index = Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return (bytes / 1024 ** index).toFixed(index ? 1 : 0) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][index];
}

function Scope({ status, external }: { status: WebdavStatus; external: boolean }) {
  return <section className="dav-scope">
    <strong><Icon name="folder" size={15} />{uiText("Project root · {0} registered", status.projects)}</strong>
    <code>{status.root}</code>
    {!!status.external && <small>{external ? uiText("Also includes {0} registered projects outside this folder.", status.external)
      : uiText("Excludes {0} registered projects outside this folder.", status.external)}</small>}
    {!!status.scope?.length && <details>
      <summary>{uiText("Projects included: {0} of {1}", status.projects + (external ? status.external : 0), status.scope.length)}</summary>
      <ul>{status.scope.map(project => <li key={project.id}>
        <span>{project.name}</span>
        <small>{!project.external ? uiText("Included") : external ? uiText("External · included") : uiText("External · excluded")}</small>
      </li>)}</ul>
    </details>}
    <small>{uiText("Includes saved files and project history. Read-only source folders and external Zotero libraries stay on this device.")}</small>
  </section>;
}

function Settings({ status, disabled, onCancel, onChange, onRun }: {
  status: WebdavStatus; disabled: boolean; onCancel: () => void; onChange: () => void;
  onRun: (action: 'test' | 'save', input: Record<string, unknown>) => void;
}) {
  const [url, setUrl] = useState(status.url);
  const [username, setUsername] = useState(status.username);
  const [external, setExternal] = useState(status.includeExternal);
  const [automatic, setAutomatic] = useState(status.intervalMinutes > 0);
  const [minutes, setMinutes] = useState(String(status.intervalMinutes || 60));
  const [confirm, setConfirm] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  // Never put secrets in React state, DOM attributes, local storage or a URL.
  const password = useRef<HTMLInputElement>(null), passphrase = useRef<HTMLInputElement>(null);
  const reuse = status.configured && status.url === url.trim() && status.username === username.trim();
  function clearSecrets() {
    password.current!.value = '';
    passphrase.current!.value = '';
  }
  function submit(action: 'save' | 'test') {
    if (!form.current?.reportValidity()) return;
    if (action === 'save' && automatic && !confirm) { setConfirm(true); return; }
    setConfirm(false);
    onRun(action, {
      url: url.trim(), username: username.trim(), password: password.current!.value || undefined,
      passphrase: passphrase.current!.value || undefined, intervalMinutes: automatic ? Number(minutes) : 0, includeExternal: external,
    });
  }
  return <form ref={form} autoComplete="off" onSubmit={e => e.preventDefault()} onChange={onChange}>
    <fieldset disabled={disabled || confirm}>
      <label>{uiText("WebDAV folder URL")}
        <input type="url" required value={url} onChange={e => { setUrl(e.target.value); clearSecrets(); }} placeholder="https://dav.example.org/files/" spellCheck={false} />
      </label>
      <small>{uiText("Use an existing HTTPS folder. Rho creates rho-sync-v1 inside it.")}</small>
      <div className="dav-pair">
        <label>{uiText("Username")}<input value={username} spellCheck={false} onChange={e => { setUsername(e.target.value); clearSecrets(); }} /></label>
        <label>{uiText("WebDAV password")}<input type="password" ref={password} autoComplete="off" placeholder={reuse && status.hasPassword ? uiText("Leave blank to keep") : ''} /></label>
      </div>
      <label>{uiText("Encryption passphrase")}
        <input type="password" ref={passphrase} autoComplete="new-password" minLength={10} required={!reuse}
          placeholder={reuse ? uiText("Leave blank to keep") : uiText("At least 10 characters")} />
      </label>
      <small><Icon name="lock" size={13} /> {uiText("Use a separate passphrase. Keep a copy somewhere safe: you need it to restore on another device.")}</small>
      {status.configured && !reuse && <small>{uiText("The address or username changed. Re-enter your credentials for this destination.")}</small>}
      <Scope status={status} external={external} />
      <label className="dav-check"><input type="checkbox" checked={external} onChange={e => setExternal(e.target.checked)} />
        {uiText("Include registered projects outside the root")}</label>
      <div className="dav-row">
        <label className="dav-check"><input type="checkbox" checked={automatic} onChange={e => setAutomatic(e.target.checked)} />
          {uiText("Upload automatically while Rho is running")}</label>
        {automatic && <label className="dav-check"><input type="number" min={5} max={1440} required value={minutes} onChange={e => setMinutes(e.target.value)} />
          {uiText("Minutes (5–1440)")}</label>}
      </div>
      <small>{status.persistent ? uiText("Windows protects saved credentials for this user.") : uiText("Settings are kept only until the service stops.")}</small>
    </fieldset>
    {confirm ? <div className="dav-confirm">
      <strong>{uiText("Upload encrypted snapshots every {0} minutes to {1}?", minutes, url.trim())}</strong>
      <div className="dav-row">
        <button type="button" autoFocus onClick={() => setConfirm(false)}>{uiText("Cancel")}</button>
        <button type="button" className="primary" onClick={() => submit('save')}>{uiText("Enable scheduled uploads")}</button>
      </div>
    </div> : <div className="dav-row">
      {status.configured && <button type="button" className="text-button" disabled={disabled} onClick={onCancel}>{uiText("Cancel")}</button>}
      <button type="button" disabled={disabled} onClick={() => submit('test')}>{uiText("Test connection")}</button>
      <button type="button" disabled={disabled} className="primary" onClick={() => submit('save')}>{uiText("Save settings")}</button>
    </div>}
  </form>;
}

export default function WebdavPanel({ client, onClose }: { client: BrowserClient; onClose: () => void }) {
  const { t, locale } = useLanguage();
  const [status, setStatus] = useState<WebdavStatus>();
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState<WebdavAction>();
  const [confirm, setConfirm] = useState<Confirm>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const sequence = useRef(0);
  const busy = pending || status?.busy;
  const settings = status && (editing || !status.configured);
  const problem = error || (!editing && status?.error);
  const last = status?.last, versions = status?.versions;
  const time = (at: string) => new Date(at).toLocaleString(locale);
  const details = (item: Pick<Snapshot, 'files' | 'bytes'>) => uiText("Files: {0} · {1}", item.files, size(item.bytes));
  function clear() {
    setError(''); setMessage('');
    if (status?.error) setStatus({ ...status, error: undefined });
  }
  async function run(action: WebdavAction, input: Record<string, unknown> = {}, background = false) {
    const id = ++sequence.current;
    if (!background) { clear(); setConfirm(undefined); setPending(action); }
    try {
      const next = await client.webdav(action, input);
      if (id !== sequence.current) return;
      if (action === 'test') { setMessage(uiText("Connected. No project data uploaded.")); return; }
      setStatus(next);
      if (action === 'save') { setEditing(false); setMessage(uiText("Settings saved. No upload started.")); }
      if (action === 'forget') setMessage(uiText("Local settings removed. Remote snapshots were kept."));
      return next;
    } catch (e) {
      if (id === sequence.current) setError(e instanceof BrowserApiError ? e.message : uiText("Connection interrupted. Refresh the status before retrying."));
    } finally {
      if (id === sequence.current) setPending(undefined);
    }
  }
  async function restoreLatest() {
    const latest = await run('preview');
    const version = latest?.versions?.[0];
    if (version) setConfirm({ action: 'restore', version });
    else if (latest) setMessage(uiText("No snapshots found."));
  }
  useEffect(() => { void run('status'); return () => { ++sequence.current; }; }, [client]);
  // A transfer might already be running when the panel opens. Only observe it; never resubmit it.
  useEffect(() => {
    if (!status || pending || confirm || error || (!status.busy && (settings || versions || !status.intervalMinutes))) return;
    const timer = setTimeout(() => void run('status', {}, true), status.busy ? 2500 : 30_000);
    return () => clearTimeout(timer);
  }, [status, pending, confirm, settings, versions, error]);

  return <div onKeyDown={e => e.stopPropagation()}>
    <header className="sheet-head">
      <h2>{uiText("WebDAV sync")}</h2>
      <button className="icon-button" aria-label={t.close} onClick={onClose}><Icon name="close" size={17} /></button>
    </header>
    <div className="sheet-body">
      {status && !status.configured && <section className="dav-onboarding">
        <strong>{uiText("Set up once, then restore after reinstall")}</strong>
        <p>{uiText("On this Windows account, Rho keeps the connection profile in its user data folder. If that folder is retained during reinstall, open this panel and choose Restore latest backup. If the folder was removed or you use another account, enter the WebDAV URL, login and encryption passphrase again.")}</p>
        <small>{uiText("Remote snapshots contain encrypted project data, not WebDAV credentials or the encryption passphrase.")}</small>
      </section>}
      {settings && <Settings status={status} disabled={!!busy} onCancel={() => { clear(); setEditing(false); }} onRun={run} onChange={clear} />}
      {status && !settings && <>
        <section className="dav-target">
          <div><strong>{status.intervalMinutes ? uiText("Every {0} minutes", status.intervalMinutes) : uiText("Manual uploads")}</strong>
            <p>{status.url}</p></div>
          <button disabled={!!busy || !!confirm} className="small-button" onClick={() => { clear(); setEditing(true); }}>{uiText("Edit settings")}</button>
        </section>
        {versions ? <>
          <div className="dav-row"><h3>{uiText("Remote snapshots · latest 100")}</h3>
            <button className="text-button" disabled={!!busy || !!confirm} onClick={() => { clear(); setStatus({ ...status, versions: undefined }); }}>{uiText("Back")}</button>
          </div>
          {versions.length === 0 ? <p>{uiText("No snapshots found.")}</p> :
            <ul className="dav-list">{versions.map(item => <li key={item.id + item.at}>
              <div><strong>{time(item.at)}</strong><small>{details(item)} · {item.id.slice(0, 12)}</small></div>
              <button disabled={!!busy || !!confirm} className="small-button" onClick={() => setConfirm({ action: 'restore', version: item })}>{uiText("Restore a copy")}</button>
            </li>)}</ul>}
        </> : <>
          <Scope status={status} external={status.includeExternal} />
          {last && <section className="dav-last">
            <strong>{last.folder ? uiText("Restored a copy · {0}", time(last.at)) : uiText("Last upload · {0}", time(last.at))}</strong>
            <p>{details(last)}</p>
            {last.folder ? <>
              <code>{last.folder}</code>
              <small>{uiText("To reopen a project, choose Open folder and select its subfolder under projects in this copy.")}</small>
              {last.skipped > 0 && <p>{uiText("Local-only files omitted on restore: {0}", last.skipped)}</p>}
            </> : <small>{uiText("New blocks uploaded: {0} · Paths excluded: {1}", last.uploaded, last.skipped)}</small>}
          </section>}
          <p>{uiText("Upload encrypted snapshots. Restore a separate copy without replacing your current projects.")}</p>
          {!confirm && <div className="dav-row">
            <button className="text-button danger" disabled={!!busy} onClick={() => setConfirm({ action: 'forget' })}>{uiText("Forget settings")}</button>
            <button disabled={!!busy} onClick={() => void restoreLatest()}><Icon name="restore" size={15} />{uiText("Restore latest backup")}</button>
            <button disabled={!!busy} onClick={() => void run('preview')}><Icon name="restore" size={15} />{uiText("View snapshots")}</button>
            <button disabled={!!busy} className="primary" onClick={() => setConfirm({ action: 'sync' })}><Icon name="arrow-up" size={15} />{uiText("Sync now")}</button>
          </div>}
        </>}
        {confirm && <div className="dav-confirm">
          <strong>{confirm.action === 'sync' ? uiText("Upload the selected projects to {0}?", status.url)
            : confirm.action === 'forget' ? uiText("Remove settings from this device and stop scheduled uploads? Remote snapshots will stay in place.")
            : uiText("Restore the {0} snapshot ({1}) to a new local folder?", time(confirm.version.at), details(confirm.version))}</strong>
          <div className="dav-row">
            <button autoFocus onClick={() => setConfirm(undefined)}>{t.cancel}</button>
            <button className={confirm.action === 'forget' ? 'danger' : 'primary'}
              onClick={() => void run(confirm.action, confirm.action === 'restore' ? { id: confirm.version.id } : {})}>
              {confirm.action === 'sync' ? uiText("Confirm upload") : confirm.action === 'forget' ? uiText("Remove local settings") : uiText("Confirm restore")}
            </button>
          </div>
        </div>}
      </>}
      {busy && !error && <p role="status">{busy === 'sync' ? uiText("Uploading encrypted snapshot…") : busy === 'restore'
        ? uiText("Restoring a local copy…") : busy === 'test' ? uiText("Checking…") : uiText("Loading…")}</p>}
      {!busy && message && <p role="status">{message}</p>}
      {!pending && problem && <div className="dav-row" role="alert">
        <span>{problem}</span>
        {(!settings || status?.busy) && <button className="small-button" onClick={() => void run('status')}>{t.refresh}</button>}
      </div>}
    </div>
  </div>;
}
