import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { processConversation } from './canvas.js';
import { conversationAncestors, conversationTree, type ConversationTreeNode } from './conversation-tree.js';
import { Icon } from './icons.js';
import { uiText } from './i18n/messages.js';
import type { SessionRow } from './project.js';
import './conversation-navigation.css';

function readIds(key: string): string[] {
  try { const value = JSON.parse(sessionStorage.getItem(key) ?? '[]'); return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []; }
  catch { return []; }
}
function saveIds(key: string, ids: string[]) { try { sessionStorage.setItem(key, JSON.stringify(ids)); } catch {} }

// The workspace browser uses the same visible row order for rendering, keyboard
// focus and Shift-click selection. Folded or closed entries never join a batch.
export function useConversationNavigation(projectId: string, sessions: SessionRow[], current: string, talking: string | null, limit: number, onClose?: (id: string) => void) {
  const storageKey = 'rho.conversations.collapsed.v1:' + projectId;
  const closedKey = 'rho.conversations.closed.v1:' + projectId;
  const [closed, setClosed] = useState(() => ({ key: closedKey, ids: readIds(closedKey) }));
  const closedIds = closed.key === closedKey ? closed.ids : readIds(closedKey);
  const [folded, setFolded] = useState(() => ({ key: storageKey, ids: readIds(storageKey) }));
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const roots = useMemo(() => conversationTree(sessions, new Set(closedIds)), [sessions, closedIds]);
  const allButton = useRef<HTMLButtonElement | null>(null);
  const relationships = sessions.map(s => s.id + ':' + (s.parentId ?? '')).sort().join('|');
  const currentId = current.startsWith('studio:') ? current.slice('studio:'.length) : '';
  const containsCurrent = (node: ConversationTreeNode<SessionRow>): boolean => node.item.id === currentId || node.item.id === talking || node.children.some(containsCurrent);
  const shown = roots.filter((node, index) => index < limit || containsCurrent(node));
  const collapsed = folded.key === storageKey ? folded.ids : readIds(storageKey);
  const shownSessions: SessionRow[] = [];
  function collect(node: ConversationTreeNode<SessionRow>) {
    shownSessions.push(node.item);
    if (!collapsed.includes(node.item.id)) node.children.forEach(collect);
  }
  shown.forEach(collect);
  useEffect(() => {
    const activeAncestors = conversationAncestors(sessions, [currentId, talking ?? '']);
    // Reopening one conversation restores that entry; closed ancestors stay closed.
    const active = new Set([currentId, talking ?? '']);
    setClosed(previous => {
      const ids = (previous.key === closedKey ? previous.ids : readIds(closedKey)).filter(id => !active.has(id));
      saveIds(closedKey, ids);
      return { key: closedKey, ids };
    });
    setFolded(previous => {
      const ids = (previous.key === storageKey ? previous.ids : readIds(storageKey)).filter(id => !activeAncestors.has(id));
      saveIds(storageKey, ids);
      return { key: storageKey, ids };
    });
  }, [storageKey, closedKey, currentId, talking, relationships]);
  function toggle(id: string) {
    const ids = collapsed.includes(id) ? collapsed.filter(item => item !== id) : [...collapsed, id];
    setFolded({ key: storageKey, ids }); saveIds(storageKey, ids);
  }
  function closeEntry(id: string) {
    const ids = [...closedIds.filter(item => item !== id), id];
    setClosed({ key: closedKey, ids }); saveIds(closedKey, ids);
    const index = shownSessions.findIndex(s => s.id === id);
    const next = shownSessions[index + 1]?.id ?? shownSessions[index - 1]?.id;
    onClose?.(id);
    focusEntry(next);
  }
  function focusEntry(id?: string) {
    requestAnimationFrame(() => ((id ? buttons.current.get(id) : null) ?? allButton.current)?.focus({ preventScroll: true }));
  }
  function registerButton(id: string, button: HTMLButtonElement | null) {
    if (button) buttons.current.set(id, button); else buttons.current.delete(id);
  }
  return { shown, shownSessions, collapsed, toggle, closeEntry, registerButton, focusEntry, allButton };
}

// Native nested lists and disclosures keep standard keyboard access. The row itself
// belongs to the workspace browser, including edit, selection and menu actions.
export function ConversationNavigation({ tree, renderRow }: {
  tree: ReturnType<typeof useConversationNavigation>;
  renderRow: (session: SessionRow, lineage: ReactNode) => ReactNode;
}) {
  function renderNode(node: ConversationTreeNode<SessionRow>, level = 0): ReactNode {
    const s = node.item, isBranch = !!s.parentId || (s.depth ?? 0) > 0;
    const depth = isBranch ? Math.max(1, s.depth ?? level) : 0;
    const folded = tree.collapsed.includes(s.id), childId = 'nav-conversation-children-' + s.id;
    const label = folded ? uiText("Expand branches: {0}", s.title) : uiText("Collapse branches: {0}", s.title);
    const lineage = <>
      {s.depth !== undefined && <span className={'nav-conversation-lineage ' + (isBranch ? 'is-branch' : 'is-main')}>{isBranch ? uiText("Branch level {0}", depth) : uiText("Main")}</span>}
      {node.parentUnavailable && <span className="nav-conversation-orphan">{uiText("Parent unavailable")}</span>}
      {node.parentClosed && <span className="nav-conversation-parent-closed">{uiText("Parent closed")}</span>}
      {folded && node.size > 1 && <span className="nav-conversation-count">{uiText("{0} descendants", node.size - 1)}</span>}
    </>;
    return <li key={s.id} className={'nav-conversation-node' + (isBranch ? ' is-branch' : ' is-main')} data-conversation-id={processConversation(s.id) ?? s.id} data-branch-depth={depth}>
      <div className="nav-conversation-row">
        {node.children.length > 0 ? <button type="button" className="nav-conversation-fold" aria-label={label} title={label} aria-expanded={!folded} aria-controls={childId} onClick={() => tree.toggle(s.id)}><Icon name="chevron" size={12} stroke={2} /></button> : <span className="nav-conversation-spacer" aria-hidden="true" />}
        {renderRow(s, lineage)}
      </div>
      {node.children.length > 0 && <ul id={childId} className={'nav-conversation-children' + (level >= 5 ? ' compact' : '')} aria-label={uiText("Branches under: {0}", s.title)} hidden={folded}>{!folded && node.children.map(child => renderNode(child, level + 1))}</ul>}
    </li>;
  }
  return tree.shown.length ? <ul className="nav-conversation-tree" aria-label={uiText("Research work tree")}>{tree.shown.map(node => renderNode(node))}</ul> : null;
}
