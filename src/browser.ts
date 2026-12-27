import { ObservationClient, httpObservation, type observationLimits, type ConversationDelta, type FullSnapshot, type FullSnapshotInput, type WorkspaceSnapshot } from './observation.js';

// This entry deliberately imports neither Node, the DOM nor optional owners.
// A tab opened on this machine needs no credential: the service authorizes the same-origin
// request as the local person. `token` is present only for a deliberately narrowed link.
export interface BrowserConnection { url: string; token?: string; expiresAt?: string; methods?: string[]; principalId?: string; root?: string; rootLabel?: string }
export interface DocxStatus { path: string; digest: string; bytes: number; modifiedAt: string }
export interface DocxVersionRef { id: string; version: string; bytes: number; createdAt: string }
export interface DocxSaveResult { path: string; digest: string; bytes: number; previous: DocxVersionRef; savedAt: string; idempotent?: boolean }
export interface SourceFolder { id: string; root: string; name: string }
export interface FolderSelection extends SourceFolder { selectionId: string; empty?: boolean }
export type ProjectSummary = RhoOutput<'project.list'>[number];
import type { EntryPresentation, PluginPresentation } from '@rho-workspace/plugin-contracts';
import type { RhoInput, RhoMethod, RhoOperationError, RhoOutput } from './contracts/contract.generated.js';
import type { TaskMapState } from './task-frame.js';
export type { TaskMapState } from './task-frame.js';
export type { EntryPresentation, PluginPresentation } from '@rho-workspace/plugin-contracts';
export interface NativeAvailability { state: 'present' | 'missing' | 'unknown'; tool: string; scope: string; checkedAt: string; methods: string[]; title?: string; body?: string }
export interface PluginSkill { id: string; version: string; digest: string; presentation?: EntryPresentation }
// These were hand-written copies of the wire contract. They are derived from the one
// generated contract (src/contracts/contract.generated.ts), so the shell cannot compile against
// a field the service does not return. Only genuinely local view-model shapes stay
// hand-written here (project bootstrap, folder selection, presentation hints).
type Catalog = RhoOutput<'capability.list'>;
export type CapabilityPlugin = Catalog['plugins'][number];
export type CapabilityOperation = Catalog['operations'][number];
export type CapabilityAction = Catalog['actions'][number];
export type ComponentDescriptor = Catalog['components'][number];
// `observation.snapshot.catalog` and `capability.list` carry the same catalog; only
// the direct operation adds the Core host report. The shell reads the snapshot form.
export type CapabilityCatalog = WorkspaceSnapshot['catalog'];
export type CapabilityList = Catalog;
export type DocumentSummary = WorkspaceSnapshot['documents'][number];
export type DocumentChange = { changeId: string; expectedRevision: number };
export type DocumentBuffer = RhoOutput<'document.read'>;
export type DocumentReceipt = NonNullable<DocumentBuffer['receipt']>;
export type DocumentHistoryEntry = NonNullable<DocumentBuffer['history']>[number];
export type DocumentHistory = RhoOutput<'document.history'>;
// A view binding names either a resource version or a document: a document at an
// exact version, or the live shared buffer of one.
export type DocumentBinding = { id: string; version: string } | { documentId: string; version: number } | { kind: 'live-document'; documentId: string };
export type ResourceSummary = RhoOutput<'resource.read'>['resource'];
// A view as the shell draws it: the contract's view fields, with bindings kept as the
// owner-facing union so both a resource and a live document binding are allowed.
export type ViewDescription = { id: string; component: string; version: string; props: Record<string, unknown>; bindings: Record<string, DocumentBinding>; selection?: string[]; protected?: boolean; presentation?: { emphasis: 'normal' | 'highlight' } };
export type GroupPresentation = NonNullable<Extract<RhoOutput<'composition.apply'>['nodes'][number], { kind: 'group' }>['presentation']>;
// A stored layout is either the legacy put record or the current structured one. The
// shell reads only the facts both carry, so this is a rendering projection of the
// contract value rather than a second definition of it.
export type CompositionSummary = {
  compositionId: string; version: number; availability?: Record<string, unknown>; author?: string; acknowledgedAt?: string;
  views: ViewDescription[];
  rootId?: string;
  nodes?: Extract<RhoOutput<'composition.apply'>['nodes'][number], { kind: 'group' | 'view' }>[];
};
export type StoredComposition = RhoOutput<'composition.read'>;
export type { WorkspaceSnapshot };
export type TablePage = RhoOutput<'data.page'>;
export type SelectionChannel = RhoOutput<'interaction.selection.read'>;
export type SelectionScope = RhoInput<'interaction.selection.read'>['scope'];
export type SelectionValue = SelectionChannel['selection'];
export type TaskMapResponse = RhoOutput<'task.map.read'>;
export type ProjectRuns = RhoOutput<'project.runs'>;
export type ProjectEntries = RhoOutput<'project.entries'>;
export type DoctorReport = RhoOutput<'project.doctor'>;

export type BrowserProcessRole = 'rho-service' | 'kernel-supervisor' | 'kernel-runner' | 'core-host';
export type BrowserProcessHealth = 'healthy' | 'stale-build' | 'detached' | 'orphaned';
export interface BrowserProcessEntry {
  pid: number;
  ppid?: number | null;
  childPid?: number | null;
  role: BrowserProcessRole;
  health: BrowserProcessHealth;
  reason: string;
  source: Array<'registry' | 'running' | 'lease' | 'os'>;
  registered: boolean;
  osVerified: boolean;
  startedAt?: string;
  detachedAt?: string | null;
  uptimeMs?: number;
  profile?: string;
  stateDir?: string;
  url?: string;
  projectRoot?: string;
  sessionId?: string;
  language?: 'r' | 'python';
  notebook?: string;
  buildId?: string;
  currentBuildId?: string;
  staleBuild?: boolean;
  leaseFile?: string;
  socketPath?: string;
  ephemeral?: boolean;
  command?: string;
}
export interface BrowserProcessStaleRecord {
  kind: 'process' | 'running' | 'lease';
  path: string;
  pid: number | null;
  reason: 'exited' | 'pid-reused' | 'invalid';
}
export interface BrowserProcessReport {
  generatedAt: string;
  osScanAvailable: boolean;
  currentPid: number;
  currentStateDir: string;
  currentUrl: string;
  processes: BrowserProcessEntry[];
  staleRecords: BrowserProcessStaleRecord[];
  orphanSockets: string[];
  summary: {
    total: number;
    healthy: number;
    staleBuild: number;
    detached: number;
    orphaned: number;
    staleRecords: number;
    orphanSockets: number;
  };
}
export interface BrowserProcessAction {
  kind: 'process' | 'stale-record' | 'orphan-socket';
  target: string;
  pid?: number;
  childPid?: number | null;
  role?: BrowserProcessRole;
  health?: BrowserProcessHealth;
  reason: string;
  result?: 'stopped' | 'removed' | 'failed' | 'skipped';
  method?: string;
  detail?: string;
}
export interface BrowserProcessPruneReport {
  dryRun: boolean;
  generatedAt: string;
  candidates: BrowserProcessAction[];
  applied: BrowserProcessAction[];
  stopped?: boolean;
  report: BrowserProcessReport;
}
export interface BrowserProcessRestartReply {
  restarting: boolean;
  reason?: string;
  previousPid: number;
  stateDir: string;
  url: string;
  buildId?: string;
}
// The error half of the envelope comes from the contract's published error object.

// Owner paths carry the host separator, so a Windows root arrives as C:\work\atlas.
// Display helpers accept either separator instead of assuming '/'.
const separator = /[\\/]/;
export function lastSegment(value: string) { return value.split(separator).filter(Boolean).at(-1) ?? ''; }
// True when child sits below parent. Compares whole segments, so /work/atlas is not
// read as a parent of /work/atlas-old.
export function beneath(child: string, parent: string) {
  if (!parent || child === parent) return false;
  const head = parent.endsWith('/') || parent.endsWith('\\') ? parent : parent + (parent.includes('\\') ? '\\' : '/');
  return child.startsWith(head);
}
// navigator.platform is deprecated; userAgentData.platform replaces it but Safari
// and Firefox still omit it, so callers pass whichever string they have. iPadOS
// reports MacIntel while userAgentData reports iOS, so both spellings have to
// resolve to an Apple keyboard carrying ⌘.
export type Platform = 'macos' | 'ios' | 'other';
export function platformKind(reported: string | undefined): Platform {
  const value = (reported ?? '').toLowerCase();
  if (/iphone|ipad|ipod|ios/.test(value)) return 'ios';
  if (/mac/.test(value)) return 'macos';
  return 'other';
}

export type ApiFailure = RhoOperationError;
export class BrowserApiError extends Error {
  readonly fatal: boolean;
  constructor(public error: ApiFailure) { super(error.message); this.fatal = ['unauthorized', 'scope', 'origin'].includes(error.kind); }
}
export class BrowserClient {
  constructor(private readonly connection: BrowserConnection, private readonly fetcher: typeof fetch = fetch) {}
  static async pair(url: string, code: string, fetcher: typeof fetch = fetch): Promise<BrowserConnection> {
    const response = await fetcher(new URL('/api/browser/pair', url), { method: 'POST', credentials: 'omit', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }), signal: AbortSignal.timeout(15000) });
    const result = await response.json();
    if (!result.ok) throw new BrowserApiError(result.error);
    return { url: new URL(url).origin, ...result.value };
  }
  call(method: 'project.graph.read', input: { projectId: string; knownRevision?: never; claimsOnly?: never; knownTurns?: never }): Promise<Extract<RhoOutput<'project.graph.read'>, { turns: unknown }>>;
  call(method: 'observation.snapshot', input: FullSnapshotInput, signal?: AbortSignal): Promise<FullSnapshot>;
  call<M extends RhoMethod>(method: M, input: RhoInput<M>, signal?: AbortSignal): Promise<RhoOutput<M>>;
  async call<M extends RhoMethod>(method: M, input: RhoInput<M>, signal?: AbortSignal): Promise<RhoOutput<M>> {
    // Native browser fetch must not receive this client as its receiver.
    const fetcher = this.fetcher;
    const response = await fetcher(new URL('/api/v2/' + method, this.connection.url), {
      method: 'POST', credentials: 'omit', headers: { ...(this.connection.token ? { authorization: 'Bearer ' + this.connection.token } : {}), 'content-type': 'application/json' },
      body: JSON.stringify(input), signal: signal ?? AbortSignal.timeout(30000),
    });
    const result = await response.json();
    if (!result.ok) throw new BrowserApiError(result.error);
    return result.value as RhoOutput<M>;
  }
  async processes(input: { scanOs?: boolean } = {}, signal?: AbortSignal): Promise<BrowserProcessReport> {
    return this.browserPost('/api/browser/processes/list', input, signal);
  }
  private authHeaders(contentType?: string): Record<string, string> {
    return { ...(this.connection.token ? { authorization: 'Bearer ' + this.connection.token } : {}), ...(contentType ? { 'content-type': contentType } : {}) };
  }
  private async readApiError(response: Response): Promise<never> {
    const result = await response.json().catch(() => ({ error: { kind: 'storage', message: `Rho returned HTTP ${response.status}.` } }));
    throw new BrowserApiError(result.error);
  }
  async zoteroDocument(action: 'start' | 'poll' | 'respond' | 'cancel', input: Record<string, unknown>): Promise<{ id: string; sequence: number; pending: boolean; done: boolean; cancelled: boolean; error?: string; request?: { command: string; arguments: unknown[] } }> {
    return this.browserPost('/api/rho/zotero-document/' + action, input);
  }
  async docxStatus(projectId: string, path: string, signal?: AbortSignal): Promise<DocxStatus> {
    const fetcher = this.fetcher;
    const response = await fetcher(new URL('/api/rho/docx/status', this.connection.url), { method: 'POST', credentials: 'omit', headers: this.authHeaders('application/json'), body: JSON.stringify({ projectId, path }), signal: signal ?? AbortSignal.timeout(30000) });
    if (!response.ok) return this.readApiError(response);
    const result = await response.json(); if (!result.ok) throw new BrowserApiError(result.error); return result.value;
  }
  async docxRead(projectId: string, path: string, signal?: AbortSignal): Promise<{ status: DocxStatus; bytes: Uint8Array }> {
    const fetcher = this.fetcher;
    const response = await fetcher(new URL('/api/rho/docx/read', this.connection.url), { method: 'POST', credentials: 'omit', headers: this.authHeaders('application/json'), body: JSON.stringify({ projectId, path }), signal: signal ?? AbortSignal.timeout(60000) });
    if (!response.ok) return this.readApiError(response);
    const bytes = new Uint8Array(await response.arrayBuffer()), digest = response.headers.get('x-rho-docx-digest') ?? '';
    let returnedPath = response.headers.get('x-rho-docx-path') ?? path;
    try { returnedPath = decodeURIComponent(returnedPath); } catch {}
    const modifiedAt = response.headers.get('x-rho-docx-modified-at') ?? '', returnedBytes = Number(response.headers.get('x-rho-docx-bytes') ?? bytes.byteLength);
    if (!/^[a-f0-9]{64}$/.test(digest) || returnedBytes !== bytes.byteLength || !modifiedAt) throw new Error('Rho returned an incomplete DOCX file state.');
    return { status: { path: returnedPath, digest, bytes: returnedBytes, modifiedAt }, bytes };
  }
  async docxHistory(projectId: string, path: string, signal?: AbortSignal): Promise<{ path: string; versions: DocxVersionRef[] }> {
    const fetcher = this.fetcher;
    const response = await fetcher(new URL('/api/rho/docx/history', this.connection.url), { method: 'POST', credentials: 'omit', headers: this.authHeaders('application/json'), body: JSON.stringify({ projectId, path }), signal: signal ?? AbortSignal.timeout(30000) });
    if (!response.ok) return this.readApiError(response);
    const result = await response.json(); if (!result.ok) throw new BrowserApiError(result.error); return result.value;
  }
  async docxHistoryRead(projectId: string, path: string, version: string, signal?: AbortSignal): Promise<{ version: DocxVersionRef; bytes: Uint8Array }> {
    const fetcher = this.fetcher;
    const response = await fetcher(new URL('/api/rho/docx/history/read', this.connection.url), { method: 'POST', credentials: 'omit', headers: this.authHeaders('application/json'), body: JSON.stringify({ projectId, path, version }), signal: signal ?? AbortSignal.timeout(60000) });
    if (!response.ok) return this.readApiError(response);
    const bytes = new Uint8Array(await response.arrayBuffer()), returnedVersion = response.headers.get('x-rho-docx-version') ?? version;
    const returnedBytes = Number(response.headers.get('x-rho-docx-bytes') ?? bytes.byteLength);
    if (!/^[a-f0-9]{64}$/.test(returnedVersion) || returnedBytes !== bytes.byteLength) throw new Error('Rho returned an incomplete DOCX history version.');
    return { version: { id: returnedVersion, version: returnedVersion, bytes: returnedBytes, createdAt: response.headers.get('x-rho-docx-created-at') ?? '' }, bytes };
  }
  async docxSave(input: { projectId: string; path: string; expectedDigest: string; contentDigest: string; changeId: string; bytes: Uint8Array }, signal?: AbortSignal): Promise<DocxSaveResult> {
    const query = new URLSearchParams({ projectId: input.projectId, path: input.path, expectedDigest: input.expectedDigest, contentDigest: input.contentDigest, changeId: input.changeId });
    const fetcher = this.fetcher;
    const response = await fetcher(new URL('/api/rho/docx/save?' + query.toString(), this.connection.url), { method: 'POST', credentials: 'omit', headers: this.authHeaders('application/vnd.openxmlformats-officedocument.wordprocessingml.document'), body: input.bytes.slice().buffer, signal: signal ?? AbortSignal.timeout(90000) });
    if (!response.ok) return this.readApiError(response);
    const result = await response.json(); if (!result.ok) throw new BrowserApiError(result.error); return result.value;
  }
  async pruneProcesses(input: { apply?: boolean; includeDetached?: boolean; pid?: number; scanOs?: boolean }, signal?: AbortSignal): Promise<BrowserProcessPruneReport> {
    return this.browserPost('/api/browser/processes/prune', input, signal);
  }
  async restartService(input: { ifStale?: boolean; stopSessions?: boolean } = {}, signal?: AbortSignal): Promise<BrowserProcessRestartReply> {
    return this.browserPost('/api/browser/processes/restart', input, signal);
  }
  private async browserPost<T>(pathname: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const fetcher = this.fetcher;
    const response = await fetcher(new URL(pathname, this.connection.url), {
      method: 'POST', credentials: 'omit',
      headers: { ...(this.connection.token ? { authorization: 'Bearer ' + this.connection.token } : {}), 'content-type': 'application/json' },
      body: JSON.stringify(input), signal: signal ?? AbortSignal.timeout(30000),
    });
    const result = await response.json();
    if (!result.ok) throw new BrowserApiError(result.error);
    return result.value as T;
  }
  private listeners = new Set<(event: ConversationDelta) => void>();
  // Cached panels survive replacement of their event stream. Keep their
  // invalidation counter on this client, separate from server cursors.
  private readonly refresh = { value: 0 };
  onConversationDelta(listener: (event: ConversationDelta) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  observe(projectId: string, limits: Partial<typeof observationLimits> = {}) {
    return new ObservationClient<WorkspaceSnapshot>(httpObservation(this.connection.url, this.connection.token, projectId, limits.maxBufferedEventBytes, this.fetcher,
      event => { for (const listener of this.listeners) listener(event); }, this.refresh), limits);
  }
}

export { refreshKey, operationEvents } from './observation.js';
