import { create } from 'zustand';
import { workspaceKey, type SessionWorkspace, type WorkspaceTab } from '@shared/types/sessionWorkspace';
import type { WorkspaceActions } from '../lib/workspace';
import type { ElectronAPI } from '@shared/types/electron';

type Change = (value: SessionWorkspace) => SessionWorkspace;
type Entry = {
  recent?: WorkspaceTab;
  attachments?: import('@shared/types/conversation').ComposerAttachmentDescriptor[];
  sessionId: string;
  value: SessionWorkspace;
  loaded: boolean;
  actions: WorkspaceActions;
  change: (change: Change) => void;
};
export const useWorkspaceStore = create<{ current: Entry | null }>(() => ({ current: null }));
const empty: SessionWorkspace = { tabs: [], active: 'chat', draft: '', steering: '', views: {} };

export function openTab(value: SessionWorkspace, tab: WorkspaceTab): SessionWorkspace {
  const active = workspaceKey(tab);
  const exists = value.tabs.some((item) => workspaceKey(item) === active);
  if (
    value.active === active &&
    exists &&
    JSON.stringify(value.tabs.find((item) => workspaceKey(item) === active)) === JSON.stringify(tab)
  )
    return value;
  return {
    ...value,
    active,
    tabs: exists ? value.tabs.map((item) => (workspaceKey(item) === active ? tab : item)) : [...value.tabs, tab],
  };
}
export function closeTab(value: SessionWorkspace, key: string): SessionWorkspace {
  const index = value.tabs.findIndex((item) => workspaceKey(item) === key);
  if (index < 0) return value;
  const tabs = value.tabs.filter((_, i) => i !== index);
  const next = tabs[index] ?? tabs[index - 1];
  const active = value.active === key ? (next ? workspaceKey(next) : 'chat') : value.active;
  return { ...value, tabs, active };
}
export function attachWorkspace(
  sessionId: string,
  api: Pick<ElectronAPI['session'], 'saveWorkspace' | 'readWorkspace'>,
  fail: (error: unknown) => void,
) {
  let pending: Change[] = [];
  let alive = true;
  let blocked = false;
  let entry: Entry;
  const publish = (value: SessionWorkspace, loaded: boolean) => {
    const recent =
      entry.value.tabs.length > value.tabs.length
        ? entry.value.tabs.find((old) => !value.tabs.some((t) => workspaceKey(old) === workspaceKey(t)))
        : entry.recent;
    entry = { ...entry, value, loaded, recent };
    useWorkspaceStore.setState({ current: entry });
  };
  const save = () => {
    if (!blocked)
      void api.saveWorkspace(sessionId, entry.value).catch((error) => {
        if (alive) fail(error);
      });
  };
  function change(transform: Change) {
    if (!alive) return;
    const value = transform(entry.value);
    if (value === entry.value) return;
    publish(value, entry.loaded);
    if (entry.loaded) save();
    else pending.push(transform);
  }
  const actions: WorkspaceActions = {
    sessionId,
    open: (tab) =>
      change((value) => {
        if (value.tabs.length >= 64 && !value.tabs.some((t) => workspaceKey(t) === workspaceKey(tab))) {
          fail(new Error('Workspace tab limit reached'));
          return value;
        }
        return openTab(value, tab);
      }),
    select: (key) =>
      change((value) =>
        value.active === key || (key !== 'chat' && !value.tabs.some((tab) => workspaceKey(tab) === key))
          ? value
          : { ...value, active: key },
      ),
    close: () => change((value) => closeTab(value, value.active)),
    update: (tab) => change((value) => (value.active === workspaceKey(tab) ? openTab(value, tab) : value)),
    view: (key, v) =>
      change((value) => {
        if (value.views[key] === v) return value;
        const views = { ...value.views, [key]: v };
        const keys = Object.keys(views);
        if (keys.length > 1500) delete views[keys[0]!];
        return { ...value, views };
      }),
  };
  entry = { sessionId, value: empty, loaded: false, actions, change };
  publish(empty, false);
  void api.readWorkspace(sessionId).then(
    ({ workspace: stored, attachments }) => {
      if (!alive) return;
      entry.attachments = attachments;
      publish(
        pending.reduce((v, apply) => apply(v), stored ?? empty),
        true,
      );
      if (pending.length) save();
      pending = [];
    },
    (error) => {
      if (!alive) return;
      blocked = true;
      publish(entry.value, true);
      fail(error);
    },
  );
  return () => {
    alive = false;
    if (useWorkspaceStore.getState().current === entry) useWorkspaceStore.setState({ current: null });
  };
}
