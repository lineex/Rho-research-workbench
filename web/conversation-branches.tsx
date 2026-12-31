import { useEffect, useId, useState, type CSSProperties, type ReactNode } from 'react';
import { BrowserApiError, type BrowserClient } from '../src/browser.js';
import type { RhoOutput } from '../src/contracts/contract.generated.js';
import { Icon } from './icons.js';
import { uiText } from './i18n/messages.js';
import { conversationTree } from './conversation-tree.js';

type BranchRead = RhoOutput<'conversation.branch.read'>;
type BranchSummary = BranchRead['conversation'];
type Handoff = BranchRead['incoming'][number];
const branchStates = ['running', 'waiting', 'completed', 'failed', 'stopped', 'unknown', 'idle'] as const;
function branchState(value: string) {
  const label = branchStates.find(state => state === value);
  return label ? uiText(label) : value;
}
const saved = (key: string) => { try { return JSON.parse(sessionStorage.getItem(key) ?? 'null'); } catch { return null; } };
const put = (key: string, value: unknown | null) => { try { if (value === null) sessionStorage.removeItem(key); else sessionStorage.setItem(key, JSON.stringify(value)); } catch {} };
const uid = (prefix: string) => prefix + '-' + crypto.randomUUID();

type BranchLinks = {
  conversation: BranchSummary; list: readonly BranchSummary[];
  title: (id: string) => string | null; onOpen: (id: string) => void;
};

// The compact path stays in reach even when a long transcript is scrolled to its end.
export function BranchNavigation({ conversation, list, title, onOpen }: BranchLinks) {
  const { branch, conversationId } = conversation;
  const children = list.filter(c => !c.trashedAt && c.branch?.parentId === conversationId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.conversationId.localeCompare(b.conversationId));
  if (!branch && !children.length) return null;
  const link = (id: string, label: string) => {
    const target = list.find(c => !c.trashedAt && c.conversationId === id);
    if (!target) return <span className="branch-missing">{label} · {uiText("Unavailable")}</span>;
    return <button type="button" data-target={id} title={title(id) || target.title} onClick={() => onOpen(id)}>{label}</button>;
  };
  return <nav className="branch-path" aria-label={uiText("Conversation lineage")} data-current={conversationId}>
    <Icon name="workflow" size={14} />
    {branch && <>
      {link(branch.rootId, uiText("Main"))}<span aria-hidden="true">›</span>
      {branch.parentId !== branch.rootId && <>{link(branch.parentId, uiText("Parent conversation"))}<span aria-hidden="true">›</span></>}
    </>}
    <strong aria-current="page">{branch ? uiText("Branch level {0}", branch.depth) : uiText("Main")}</strong>
    {children.length > 0 && <select aria-label={uiText("Open a direct child branch")} value="" onChange={e => { if (e.target.value) onOpen(e.target.value); }}>
      <option value="" disabled>{uiText("Child branches ({0})", children.length)}</option>
      {children.map(item => <option key={item.conversationId} value={item.conversationId}>{title(item.conversationId) || item.title}</option>)}
    </select>}
  </nav>;
}

export type TurnBranchConfig = {
  client: BrowserClient;
  projectId: string;
  conversationId: string;
  turnId: string;
  onOpen: (conversationId: string) => void;
  disabled?: boolean;
};

// Put the recursive branch action as a compact icon button in the turn footer action row,
// while rendering its expandable goal form on a full-width row below the footer.
export function useTurnBranch(config: TurnBranchConfig | null | undefined) {
  const [expanded, setExpanded] = useState(false), [goal, setGoal] = useState(''), [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  const inputId = 'branch-goal-' + useId().replace(/:/g, '');
  const projectId = config?.projectId ?? '';
  const conversationId = config?.conversationId ?? '';
  const turnId = config?.turnId ?? '';
  const disabled = config?.disabled ?? false;
  useEffect(() => {
    setExpanded(false);
    setGoal('');
    setProblem('');
  }, [projectId, conversationId, turnId]);
  if (!config) return { trigger: null, form: null };
  const { client, onOpen } = config;
  const storage = 'rho.conversation.branch.v1:' + projectId + ':' + conversationId + ':turn:' + turnId;
  const label = expanded ? uiText("Cancel branch") : uiText("Create branch");
  const start = async () => {
    const text = goal.trim();
    if (!text || disabled || busy) return;
    setBusy(true); setProblem('');
    try {
      const source = await client.call('conversation.branch.read', { projectId, conversationId, turnId });
      if (!source.anchors.some(anchor => anchor.turnId === turnId)) {
        setProblem(uiText("This answer is no longer available as a branch point. Refresh the conversation and try again."));
        return;
      }
      const maxDepth = Number((source.limits as { maxDepth?: number } | undefined)?.maxDepth ?? 32);
      if ((source.branch?.depth ?? 0) >= maxDepth) {
        setProblem(uiText("This conversation has reached the maximum branch depth of {0}.", maxDepth));
        return;
      }
      const prior = saved(storage) as { changeId?: string; expectedVersion?: number; turnId?: string; text?: string } | null;
      const request = prior?.changeId && prior.turnId === turnId && prior.text === text && Number.isInteger(prior.expectedVersion)
        ? prior as { changeId: string; expectedVersion: number; turnId: string; text: string }
        : { changeId: uid('branch'), expectedVersion: source.conversation.version, turnId, text };
      put(storage, request);
      const reply = await client.call('conversation.start', {
        projectId, changeId: request.changeId, text: request.text,
        branch: { conversationId, turnId: request.turnId, expectedVersion: request.expectedVersion },
      });
      put(storage, null); setGoal(''); setExpanded(false);
      onOpen(reply.conversation.conversationId);
    } catch (error) {
      if (error instanceof BrowserApiError && error.error.kind === 'conflict') put(storage, null);
      setProblem(error instanceof Error ? error.message : uiText("The child conversation was not confirmed. Retry the same branch request."));
    } finally { setBusy(false); }
  };
  const trigger = (
    <button
      type="button"
      className={'icon-button copy-button turn-branch-trigger' + (expanded ? ' is-active' : '')}
      aria-expanded={expanded}
      aria-label={label}
      title={expanded ? uiText("Cancel branch") : uiText("Start a child conversation from this answer and add it to the Research work tree")}
      disabled={disabled || busy}
      onClick={() => { setExpanded(value => !value); setProblem(''); }}
    >
      <Icon name="workflow" size={13} />
    </button>
  );
  const form = expanded ? (
    <form className="turn-branch-form" onSubmit={event => { event.preventDefault(); void start(); }}>
      <label htmlFor={inputId}>{uiText("Branch goal")}</label>
      <textarea id={inputId} rows={2} maxLength={16384} value={goal} onChange={event => setGoal(event.target.value)} placeholder={uiText("What should this branch investigate or verify?")} autoFocus />
      <p>{uiText("Starts a child conversation from this answer. It will appear in the Research work tree and can have its own child branches.")}</p>
      {problem && <p className="turn-branch-error" role="alert">{problem}</p>}
      <div className="turn-branch-actions">
        <button type="submit" className="small-button" disabled={disabled || busy || !goal.trim()}>{busy ? uiText("Creating…") : uiText("Start branch")}</button>
        <button type="button" className="small-button" disabled={busy} onClick={() => { setExpanded(false); setProblem(''); }}>{uiText("Cancel")}</button>
      </div>
    </form>
  ) : null;
  return { trigger, form };
}

export function CreateBranchAction(props: TurnBranchConfig) {
  const { trigger, form } = useTurnBranch(props);
  return <>{trigger}{form}</>;
}

export function ConversationBranches({ client, projectId, conversation, list, title, onOpen, disabled = false }: BranchLinks & {
  client: BrowserClient; projectId: string; disabled?: boolean;
}) {
  const storage = 'rho.conversation.branch.v1:' + projectId + ':' + conversation.conversationId;
  const [data, setData] = useState<BranchRead | null>(null), [anchor, setAnchor] = useState(''), [goal, setGoal] = useState('');
  const [summary, setSummary] = useState(''), [paths, setPaths] = useState(''), [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(''), [problem, setProblem] = useState(''), [notice, setNotice] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const currentAnchor = anchor || data?.anchors.at(-1)?.turnId || '';
  const maxDepth = Number((data?.limits as { maxDepth?: number } | undefined)?.maxDepth ?? 32);
  const canCreateChild = (data?.branch?.depth ?? 0) < maxDepth;
  const rootId = conversation.branch?.rootId ?? conversation.conversationId;
  const family = list.filter(c => !c.trashedAt && (c.conversationId === rootId || c.branch?.rootId === rootId))
    .map(c => `${c.conversationId}:${c.version}:${c.state}`).sort().join('|');
  useEffect(() => {
    let active = true;
    client.call('conversation.branch.read', { projectId, conversationId: conversation.conversationId, ...(anchor ? { turnId: anchor } : {}) }).then(value => {
      if (!active) return;
      setData(value); setProblem('');
    }, error => { if (active) setProblem(error instanceof Error ? error.message : uiText("Branch history could not be read.")); });
    return () => { active = false; };
  }, [client, projectId, conversation.conversationId, conversation.version, family, anchor, refreshKey]);
  const refresh = () => setRefreshKey(n => n + 1);
  const review = async (handoff: Handoff, decision: 'accepted' | 'needs-changes') => {
    const note = reviewNotes[handoff.id] ?? '';
    if (decision === 'needs-changes' && !note.trim()) { setProblem(uiText("Add a review note before requesting changes.")); return; }
    const key = storage + ':review:' + handoff.id;
    const prior = saved(key);
    const req = prior && prior.expectedVersion === data?.conversation.version && prior.decision === decision && prior.note === note
      ? prior : { changeId: uid('review'), expectedVersion: data?.conversation.version ?? conversation.version, decision, note };
    put(key, req); setBusy('review:' + handoff.id); setProblem(''); setNotice('');
    try {
      await client.call('conversation.handoff.review', { projectId, conversationId: conversation.conversationId, handoffId: handoff.id, ...req });
      put(key, null); setNotice(decision === 'accepted' ? uiText("Result accepted. It will be included in the next parent message while its source and files stay current.") : uiText("Changes requested from the child conversation.")); refresh();
    } catch (error) { setProblem(error instanceof Error ? error.message : uiText("The review was not confirmed. Retry the same review.")); }
    finally { setBusy(''); }
  };
  const sync = async () => {
    if (!data?.parent) return;
    const key = storage + ':sync';
    setBusy('sync'); setProblem(''); setNotice('');
    try {
      const parent = await client.call('conversation.branch.read', { projectId, conversationId: data.parent.conversationId });
      const turnId = parent.anchors.at(-1)?.turnId;
      if (!turnId) { setProblem(uiText("The parent has no settled message to synchronize.")); return; }
      const child = await client.call('conversation.branch.read', { projectId, conversationId: conversation.conversationId });
      const prior = saved(key);
      const req = prior && prior.turnId === turnId && prior.expectedVersion === child.conversation.version && prior.parentVersion === parent.conversation.version
        ? prior : { changeId: uid('sync'), expectedVersion: child.conversation.version, parentVersion: parent.conversation.version, turnId };
      put(key, req);
      await client.call('conversation.branch.sync', { projectId, conversationId: conversation.conversationId, ...req });
      put(key, null); setNotice(uiText("A new parent snapshot is ready for this branch’s next message. Earlier turns keep their original context.")); refresh();
    } catch (error) { setProblem(error instanceof Error ? error.message : uiText("Context sync was not confirmed. Retry the same sync.")); }
    finally { setBusy(''); }
  };
  const submit = async () => {
    if (!data || !currentAnchor || !summary.trim()) { setProblem(uiText("Choose a settled source message and write a result summary.")); return; }
    const key = storage + ':submit';
    const request = { turnId: currentAnchor, summary, paths: paths.split(/\r?\n/).map(p => p.trim()).filter(Boolean) };
    const prior = saved(key);
    const req = prior && prior.expectedVersion === data.conversation.version && prior.turnId === request.turnId && prior.summary === request.summary && JSON.stringify(prior.paths) === JSON.stringify(request.paths)
      ? prior : { changeId: uid('handoff'), expectedVersion: data.conversation.version, ...request };
    put(key, req); setBusy('submit'); setProblem(''); setNotice('');
    try {
      await client.call('conversation.handoff.submit', { projectId, conversationId: conversation.conversationId, ...req });
      put(key, null); setSummary(''); setPaths(''); setNotice(uiText("The result is in the parent inbox. It has not started a parent Agent turn.")); refresh();
    } catch (error) { setProblem(error instanceof Error ? error.message : uiText("The result was not confirmed. Retry the same handoff.")); }
    finally { setBusy(''); }
  };
  const start = async () => {
    if (!data || !currentAnchor || !goal.trim()) { setProblem(uiText("Choose a settled source message and describe the branch goal.")); return; }
    const key = storage + ':start';
    const prior = saved(key);
    const req = prior && prior.expectedVersion === data.conversation.version && prior.turnId === currentAnchor && prior.text === goal
      ? prior : { changeId: uid('branch'), expectedVersion: data.conversation.version, turnId: currentAnchor, text: goal };
    put(key, req); setBusy('start'); setProblem(''); setNotice('');
    try {
      const reply = await client.call('conversation.start', { projectId, changeId: req.changeId, text: req.text, branch: { conversationId: conversation.conversationId, turnId: req.turnId, expectedVersion: req.expectedVersion } });
      put(key, null); setGoal(''); onOpen(reply.conversation.conversationId);
    } catch (error) { setProblem(error instanceof Error ? error.message : uiText("The child conversation was not confirmed. Retry the same branch request.")); }
    finally { setBusy(''); }
  };
  const treeRoots = conversationTree((data?.tree ?? []).map(item => ({
    ...item, id: item.conversationId, when: item.lastAt, parentId: item.branch?.parentId,
  })));
  const renderBranch = ({ item, children, parentUnavailable }: typeof treeRoots[number]): ReactNode => {
    const current = item.conversationId === conversation.conversationId;
    const depth = item.branch?.depth ?? 0;
    return <div className="branch-tree-node" key={item.conversationId} style={{ '--branch-indent': depth < 6 ? '9px' : depth < 12 ? '4px' : '0px' } as CSSProperties}>
      <button type="button" className={'branch-tree-row' + (current ? ' is-current' : '')} aria-current={current ? 'page' : undefined} onClick={() => onOpen(item.conversationId)}>
        <span>{depth ? uiText("Branch level {0}", depth) : uiText("Main")}{current && <> · {uiText("Current")}</>}{parentUnavailable && <> · {uiText("Parent unavailable")}</>}</span><small><span>{branchState(item.state)}</span> · {item.turns} <span>{uiText("messages")}</span></small><strong translate="no">{title(item.conversationId) || item.branch?.goal || item.title}</strong>
      </button>
      {!!children.length && <div className="branch-tree-children">{children.map(renderBranch)}</div>}
    </div>;
  };
  const parentName = data?.parent && (title(data.parent.conversationId) || data.parent.title);
  return <details className="conversation-branches">
    <summary><strong>{uiText("Research work tree")}</strong><span>{uiText("{0} conversations", data?.tree.length ?? 0)}</span>{data?.incoming.some(h => h.status === 'pending') && <b>{uiText("Parent inbox")}</b>}</summary>
    <div className="branch-refresh"><button type="button" className="small-button" disabled={!!busy} onClick={refresh}>{uiText("Refresh research work tree and file versions")}</button></div>
    {problem && <p className="branch-message branch-error" role="alert">{problem}</p>}
    {notice && <p className="branch-message" role="status">{notice}</p>}
    {data?.parent && <div className="branch-parent"><span>{uiText("Parent conversation")}</span><button type="button" onClick={() => onOpen(data.parent!.conversationId)}>{parentName} · {data.branch?.snapshots.at(-1)?.parentTurnId}</button></div>}
    {data?.parentMissing && <p className="branch-message branch-stale">{uiText("Parent conversation is no longer listed. This branch keeps its inherited snapshot.")}</p>}
    {data?.parentUpdated && data.parent && <div className="branch-sync"><p>{uiText("Parent updated · your current snapshot stays fixed until you sync it.")}</p><button type="button" className="small-button" disabled={disabled || !!busy || !data.anchors.length} onClick={() => void sync()}>{busy === 'sync' ? uiText("Syncing…") : uiText("Sync latest parent context")}</button></div>}
    {data?.branch?.snapshots.at(-1) && <details className="branch-context"><summary>{uiText("Inherited context · {0}", data.branch.snapshots.at(-1)!.hash.slice(0, 12))}</summary><p>{uiText("Snapshot from {0} at message {1}. This conversation and its Agent session are independent; project files and live notebooks remain shared.", data.branch.snapshots.at(-1)!.parentTitle, data.branch.snapshots.at(-1)!.parentTurnId)}</p><pre translate="no">{data.branch.snapshots.at(-1)!.context}</pre></details>}
    {!!data?.tree.length && <div className="branch-tree"><h4>{uiText("Research work tree")}</h4><p className="branch-message">{uiText("Each branch is an independent conversation. Open any node to continue it with child branches.")}</p>{treeRoots.map(renderBranch)}</div>}
    {data?.anchors.length && canCreateChild ? <div className="branch-form"><h4>{uiText("Create a child conversation · depth {0} of {1}", (data?.branch?.depth ?? 0) + 1, maxDepth)}</h4><label>{uiText("Source message")}<select value={currentAnchor} onChange={e => setAnchor(e.target.value)}>{data.anchors.map(item => <option key={item.turnId} value={item.turnId}>{item.turnId} · {item.text}</option>)}</select></label>
      {data.preview && <details className="branch-preview"><summary>{uiText("Inherited context preview · {0}", data.preview.hash.slice(0, 12))}</summary><pre>{data.preview.context}</pre></details>}
      <label>{uiText("Branch goal")}<textarea rows={2} maxLength={16384} value={goal} onChange={e => setGoal(e.target.value)} placeholder={uiText("For example: independently reproduce the primary model and check its assumptions")} /></label>
      <p>{uiText("Starts a separate conversation with a frozen context snapshot. The child can create its own children. Rho creates an output folder; project files and live notebooks remain shared.")}</p>
      <button type="button" className="small-button" disabled={disabled || !!busy || !goal.trim()} onClick={() => void start()}>{busy === 'start' ? uiText("Creating…") : uiText("Create child conversation")}</button>
    </div> : !canCreateChild ? <p className="branch-message">{uiText("This branch has reached the maximum depth of {0}.", maxDepth)}</p> : <p className="branch-message">{uiText("A completed conversation message will appear here as a branch point.")}</p>}
    {data?.branch && data.parent && <div className="branch-form branch-handoff"><h4>{uiText("Return a result to the parent")}</h4><label>{uiText("Source message")}<select value={currentAnchor} onChange={e => setAnchor(e.target.value)}>{data.anchors.map(item => <option key={item.turnId} value={item.turnId}>{item.turnId} · {item.text}</option>)}</select></label><label>{uiText("Result summary")}<textarea rows={3} maxLength={8000} value={summary} onChange={e => setSummary(e.target.value)} placeholder={uiText("Summarize the finding, files created, checks performed, and remaining uncertainty.")} /></label><label>{uiText("Result file paths")}<textarea rows={2} value={paths} onChange={e => setPaths(e.target.value)} placeholder={'research/branches/' + conversation.conversationId + '/results.csv'} /></label><p>{uiText("Optional project-relative paths are recorded with SHA-256 hashes. The parent reviews each result before the next parent message can use it.")}</p><button type="button" className="small-button" disabled={disabled || !!busy || !summary.trim()} onClick={() => void submit()}>{busy === 'submit' ? uiText("Submitting…") : uiText("Submit result to parent")}</button></div>}
    {!!data?.outgoing.length && <div className="branch-handoffs"><h4>{uiText("Returned results")}</h4>{data.outgoing.map(h => <HandoffCard key={h.id} handoff={h} parent={true} note={reviewNotes[h.id] ?? ''} setNote={value => setReviewNotes(old => ({ ...old, [h.id]: value }))} busy={busy === 'review:' + h.id} disabled={disabled} onReview={decision => void review(h, decision)} onOpen={() => onOpen(h.parentId)} />)}</div>}
    {!!data?.incoming.length && <div className="branch-handoffs"><h4>{uiText("Parent inbox")}</h4>{data.incoming.map(h => <HandoffCard key={h.id} handoff={h} parent={false} note={reviewNotes[h.id] ?? ''} setNote={value => setReviewNotes(old => ({ ...old, [h.id]: value }))} busy={busy === 'review:' + h.id} disabled={disabled} onReview={decision => void review(h, decision)} onOpen={() => onOpen(h.sourceConversationId)} />)}</div>}
  </details>;
}
function HandoffCard({ handoff, parent, note, setNote, busy, disabled, onReview, onOpen }: {
  handoff: Handoff; parent: boolean; note: string; setNote: (value: string) => void; busy: boolean; disabled: boolean;
  onReview: (decision: 'accepted' | 'needs-changes') => void; onOpen: () => void;
}) {
  const decision = handoff.decisions.at(-1);
  return <article className="branch-handoff-card"><header><button type="button" onClick={onOpen}>{parent ? handoff.sourceTitle : uiText("Parent conversation")}</button><span className={'branch-status is-' + (handoff.freshness === 'stale' ? 'stale' : handoff.status)}>{handoff.freshness === 'stale' ? uiText("Stale") : uiText(handoff.status)}</span></header><p translate="no">{handoff.summary}</p>
    <small><span>{uiText("Source")}</span> {handoff.sourceTurnId} · <span>{uiText(handoff.sourceState)}</span>{handoff.sourceAdvanced && <> · <span>{uiText("Child has newer messages")}</span></>}</small>
    {!!handoff.evidence.length && <ul>{handoff.evidence.map(file => <li key={file.path}>{file.path} · {file.sha256.slice(0, 12)} · {uiText(file.state)}</li>)}</ul>}
    {decision?.note && <blockquote translate="no">{decision.note}</blockquote>}
    {!parent && <><label>{uiText("Review note")}<textarea rows={2} value={note} onChange={e => setNote(e.target.value)} placeholder={uiText("Explain what to revise or verify")} /></label><div className="branch-review-actions"><button type="button" className="small-button" disabled={disabled || busy || handoff.freshness !== 'current'} title={handoff.freshness !== 'current' ? uiText("The source message or one of its files changed. Request an updated result.") : ''} onClick={() => onReview('accepted')}>{busy ? uiText("Reviewing…") : uiText("Accept result")}</button><button type="button" className="small-button" disabled={disabled || busy || !note.trim()} onClick={() => onReview('needs-changes')}>{uiText("Request changes")}</button></div>{handoff.freshness === 'stale' && <small className="branch-stale">{uiText("Source message or file changed. Ask the child to submit an updated result.")}</small>}</>}
  </article>;
}
