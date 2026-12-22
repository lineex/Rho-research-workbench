import { requireThat } from '@rho-workspace/plugin-contracts';

export const zoteroDocumentCommands = ['addEditCitation', 'addEditBibliography', 'refresh', 'setDocPrefs'] as const;
export type ZoteroDocumentCommand = typeof zoteroDocumentCommands[number];
export type ZoteroRequest = { command: string; arguments: unknown[] };
type Owner = { principalId: string; projectId: string; path: string };
type Lease = Owner & { id: string; docId: string; command: string; sequence: number; request?: ZoteroRequest;
  pending: boolean; done: boolean; error?: string; cancelled: boolean; touched: number; timer?: ReturnType<typeof setTimeout>;
  accepted: Map<number, string>; steps: number };
const maxBytes = 2 * 1024 * 1024;
const text = (e: unknown) => e instanceof Error ? e.message : String(e);

/** One Zotero HTTP integration transaction per application. No arbitrary URL or MCP proxy. */
export class ZoteroDocuments {
  private leases = new Map<string, Lease>();
  private active?: Lease;
  private readonly endpoint: string;
  constructor(private fetcher: typeof fetch = fetch, private idleMs = 60_000, port = process.env.RHO_ZOTERO_HTTP_PORT ?? '23119') {
    requireThat(/^\d{1,5}$/.test(String(port)) && Number(port) >= 1024 && Number(port) <= 65535, 'invalid', 'RHO_ZOTERO_HTTP_PORT must be a local port from 1024 to 65535.');
    this.endpoint = `http://127.0.0.1:${Number(port)}/connector/document/`;
  }
  private owned(owner: Owner, id: unknown) {
    requireThat(typeof id === 'string', 'invalid', 'A Zotero transaction id is required.');
    const lease = this.leases.get(id);
    requireThat(lease && lease.principalId === owner.principalId && lease.projectId === owner.projectId && lease.path === owner.path,
      'scope', 'This Zotero transaction belongs to another document or browser.');
    return lease;
  }
  private touch(lease: Lease) {
    lease.touched = Date.now(); clearTimeout(lease.timer);
    if (!lease.done) {
      lease.timer = setTimeout(() => { lease.cancelled = true; void this.drain(lease); }, this.idleMs);
      lease.timer.unref();
    }
  }
  private view(lease: Lease) {
    return { id: lease.id, sequence: lease.sequence, pending: lease.pending, done: lease.done,
      cancelled: lease.cancelled, ...(lease.request ? { request: lease.request } : {}), ...(lease.error ? { error: lease.error } : {}) };
  }
  start(owner: Owner, id: unknown, command: unknown, docId: unknown) {
    requireThat(typeof id === 'string' && /^[a-zA-Z0-9-]{16,80}$/.test(id), 'invalid', 'Invalid Zotero request identity.');
    requireThat(typeof docId === 'string' && /^[a-zA-Z0-9-]{16,100}$/.test(docId), 'invalid', 'Invalid Zotero document identity.');
    requireThat(zoteroDocumentCommands.includes(command as ZoteroDocumentCommand), 'invalid', 'Unknown Zotero document command.');
    const old = this.leases.get(id);
    if (old) {
      this.owned(owner, id); requireThat(old.command === command && old.docId === docId, 'conflict', 'Zotero request identity was reused with different input.');
      this.touch(old); return this.view(old);
    }
    requireThat(!this.active || this.active.done, 'conflict', 'Another Zotero dialog is active. Finish or cancel it first.');
    for (const [key, value] of this.leases) if (value.done && Date.now() - value.touched > 300_000) this.leases.delete(key);
    requireThat(this.leases.size < 32, 'limit', 'Zotero transaction history is full; wait five minutes before starting another dialog.', { maximum: 32 });
    const lease: Lease = { ...owner, id, docId, command: command as string, sequence: 0, pending: false, done: false,
      cancelled: false, touched: Date.now(), accepted: new Map(), steps: 0 };
    this.leases.set(id, lease); this.active = lease; this.touch(lease);
    void this.exchange(lease, 'execCommand', { command, docId }); return this.view(lease);
  }
  poll(owner: Owner, id: unknown) { const lease = this.owned(owner, id); this.touch(lease); return this.view(lease); }
  respond(owner: Owner, id: unknown, sequence: unknown, value: unknown) {
    const lease = this.owned(owner, id);
    requireThat(Number.isInteger(sequence) && Number(sequence) >= 1, 'invalid', 'A Zotero response sequence is required.');
    const encoded = JSON.stringify(value ?? null);
    requireThat(Buffer.byteLength(encoded) <= maxBytes, 'limit', 'Zotero response exceeds 2 MiB.', { maximum: maxBytes });
    const previous = lease.accepted.get(Number(sequence));
    if (previous !== undefined) { requireThat(previous === encoded, 'conflict', 'This Zotero command was already answered differently.'); this.touch(lease); return this.view(lease); }
    requireThat(!lease.done && !lease.cancelled && !lease.pending && lease.request && sequence === lease.sequence,
      'conflict', 'The Zotero command is no longer waiting for this response.');
    lease.accepted.set(Number(sequence), encoded); this.touch(lease);
    void this.exchange(lease, 'respond', value ?? null); return this.view(lease);
  }
  cancel(owner: Owner, id: unknown) {
    const lease = this.owned(owner, id); lease.cancelled = true; this.touch(lease); void this.drain(lease); return this.view(lease);
  }
  private finish(lease: Lease, error?: string) {
    lease.done = true; lease.pending = false; lease.request = undefined; lease.error = error;
    clearTimeout(lease.timer); lease.touched = Date.now(); if (this.active === lease) this.active = undefined;
  }
  private async exchange(lease: Lease, action: 'execCommand' | 'respond', value: unknown) {
    lease.pending = true; lease.request = undefined;
    try {
      const response = await this.fetcher(this.endpoint + action, { method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-zotero-connector-api-version': '3' }, body: JSON.stringify(value), signal: AbortSignal.timeout(15 * 60_000) });
      if (!response.ok) throw new Error(response.status === 503 ? 'Zotero has another active citation dialog. Close it before retrying.' : `Zotero returned HTTP ${response.status} at ${new URL(this.endpoint).host}. If this port belongs to another application, configure matching Zotero httpServer.port and RHO_ZOTERO_HTTP_PORT values.`);
      const reader = response.body?.getReader(); let bytes = 0, chunks: Uint8Array[] = [];
      if (reader) try { for (;;) { const item = await reader.read(); if (item.done) break; bytes += item.value.byteLength;
        if (bytes > maxBytes) { await reader.cancel(); throw new Error('Zotero command exceeds 2 MiB.'); } chunks.push(item.value); } } finally { reader.releaseLock(); }
      const packet = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requireThat(packet && typeof packet.command === 'string' && Array.isArray(packet.arguments), 'invalid', 'Zotero returned an invalid document command.');
      lease.sequence++; lease.steps++;
      if (packet.command === 'Document.complete') { this.finish(lease); return; }
      lease.request = packet; lease.pending = false;
      if (lease.cancelled) await this.drain(lease);
    } catch (error) {
      const detail = text(error);
      const network = error instanceof TypeError || /fetch|connect|socket|network/i.test(detail)
        ? ` Could not reach Zotero at ${new URL(this.endpoint).host}; if Zotero uses another local HTTP port, set RHO_ZOTERO_HTTP_PORT to the same port.`
        : '';
      this.finish(lease, `${detail}.${network} Open Zotero on this machine; if a citation dialog remains open, cancel that dialog before retrying.`);
    }
  }
  private async drain(lease: Lease): Promise<void> {
    if (lease.done || lease.pending || !lease.request) return;
    if (lease.steps > 512) { this.finish(lease, 'Zotero cleanup exceeded 512 commands. Close its native dialog before retrying.'); return; }
    const command = lease.request.command;
    const response = command === 'Document.displayAlert' ? 0 : command === 'Document.activate' || command === 'Document.cleanup' ? null
      : { error: 'Alert', message: 'The Rho document operation was cancelled.', stack: '' };
    await this.exchange(lease, 'respond', response);
  }
  close() { for (const lease of this.leases.values()) { clearTimeout(lease.timer); if (!lease.done) { lease.cancelled = true; void this.drain(lease); } } }
}
