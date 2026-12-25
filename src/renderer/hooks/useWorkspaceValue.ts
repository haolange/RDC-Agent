import { useCallback, useState } from 'react';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useWorkspace } from '../lib/workspace';

export function useWorkspaceValue<T extends boolean | number | string>(
  key: string | null,
  initial: T,
): [T, (value: T) => void] {
  const workspace = useWorkspace();
  const [local, setLocal] = useState(initial);
  const stored = useWorkspaceStore((s) =>
    key && workspace && s.current?.sessionId === workspace.sessionId ? s.current.value.views[key] : undefined,
  );
  const write = useCallback(
    (value: T) => {
      if (key && workspace) workspace.view(key, value);
      else setLocal(value);
    },
    [key, workspace],
  );
  return [workspace && key ? (typeof stored === typeof initial ? (stored as T) : initial) : local, write];
}
