import { useCallback, useMemo, useState } from 'react';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import { buildComposerSessionScopeKey } from '../../lib/composerSessionScope';

export function useScopedPromptDraft(projectId: string | null | undefined, sessionId: string | null | undefined) {
  const [promptDraftsByScope, setPromptDraftsByScope] = useState<Record<string, string>>({});
  const scopeKey = useMemo(() => buildComposerSessionScopeKey(projectId, sessionId), [projectId, sessionId]);
  const saved = useWorkspaceStore((s) => (s.current?.sessionId === sessionId ? s.current?.value.draft : undefined));
  const promptValue = saved ?? promptDraftsByScope[scopeKey] ?? '';
  const setPromptValue = useCallback(
    (value: string) => {
      const entry = useWorkspaceStore.getState().current;
      if (entry && entry.sessionId === sessionId) {
        entry.change((v) => ({ ...v, draft: value }));
        return;
      }
      setPromptDraftsByScope((current) => {
        if (!value) {
          const { [scopeKey]: _removed, ...rest } = current;
          return rest;
        }
        return { ...current, [scopeKey]: value };
      });
    },
    [scopeKey, sessionId],
  );

  return { promptValue, setPromptValue };
}
