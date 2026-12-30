import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

export type StudioLayoutMode = 'time' | 'split';

export interface StudioWindowItem {
  id: string;
  label: string;
  open: () => void;
}

export interface StudioWindowGroup {
  label: string;
  items: StudioWindowItem[];
}

export interface StudioReplayStep {
  id: string;
  time: string;
  title: string;
  meta?: string;
  kind: 'look' | 'explore' | 'build' | 'work' | 'answer';
  current: boolean;
  later: boolean;
  jump: () => void;
}

export interface StudioReplayGroup {
  id: string;
  prompt: string;
  steps: StudioReplayStep[];
}

export interface StudioReplayState {
  active: boolean;
  atLabel?: string | null;
  toggle: () => void;
  groups: StudioReplayGroup[];
}

export interface StudioToolbarState {
  mode: StudioLayoutMode;
  canSwitchLayout: boolean;
  onChangeMode: (next: StudioLayoutMode) => void;
  timelineOrder?: { newest: boolean; toggle: () => void };
  windowGroups: StudioWindowGroup[];
  replay?: StudioReplayState;
}

type ToolbarContextValue = {
  state: StudioToolbarState | null;
  setState: (next: StudioToolbarState | null) => void;
};

const StudioToolbarContext = createContext<ToolbarContextValue>({
  state: null,
  setState: () => {},
});

export function StudioToolbarProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<StudioToolbarState | null>(null);
  const value = useMemo(() => ({ state, setState }), [state]);
  return <StudioToolbarContext.Provider value={value}>{children}</StudioToolbarContext.Provider>;
}

export function useStudioToolbarState(): StudioToolbarState | null {
  return useContext(StudioToolbarContext).state;
}

export function useRegisterStudioToolbar(state: StudioToolbarState | null) {
  const { setState } = useContext(StudioToolbarContext);
  const latest = useRef(state);
  latest.current = state;

  // Re-publish when observable metadata changes while reading latest callbacks through a ref-stable wrapper.
  const signature = state
    ? JSON.stringify({
        mode: state.mode,
        canSwitchLayout: state.canSwitchLayout,
        newest: state.timelineOrder?.newest ?? null,
        replayActive: state.replay?.active ?? null,
        replayAt: state.replay?.atLabel ?? null,
        replaySteps: state.replay?.groups.map(g => [
          g.id,
          g.prompt,
          g.steps.map(s => [s.id, s.time, s.title, s.meta ?? '', s.current, s.later]),
        ]) ?? null,
        groups: state.windowGroups.map(g => [g.label, g.items.map(i => [i.id, i.label])]),
      })
    : '';

  useEffect(() => {
    if (!latest.current) {
      setState(null);
      return;
    }
    setState({
      mode: latest.current.mode,
      canSwitchLayout: latest.current.canSwitchLayout,
      onChangeMode: next => latest.current?.onChangeMode(next),
      timelineOrder: latest.current.timelineOrder
        ? {
            newest: latest.current.timelineOrder.newest,
            toggle: () => latest.current?.timelineOrder?.toggle(),
          }
        : undefined,
      windowGroups: latest.current.windowGroups.map((group, gi) => ({
        label: group.label,
        items: group.items.map((item, ii) => ({
          id: item.id,
          label: item.label,
          open: () => latest.current?.windowGroups[gi]?.items[ii]?.open(),
        })),
      })),
      replay: latest.current.replay
        ? {
            active: latest.current.replay.active,
            atLabel: latest.current.replay.atLabel ?? null,
            toggle: () => latest.current?.replay?.toggle(),
            groups: latest.current.replay.groups.map((group, gi) => ({
              id: group.id,
              prompt: group.prompt,
              steps: group.steps.map((step, si) => ({
                ...step,
                jump: () => latest.current?.replay?.groups[gi]?.steps[si]?.jump(),
              })),
            })),
          }
        : undefined,
    });
  }, [signature, setState]);

  useEffect(() => () => setState(null), [setState]);
}
