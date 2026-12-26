import { createContext, useCallback, useContext } from 'react';
import { AGENT_MODE_MAP } from '@shared/constants/agents';
import { useWorkspace } from '../../lib/workspace';
import { useAppSettingsStore } from '../../stores/appSettingsStore';
import type { ContextCategoryId } from '@shared/types/session';
import type { WorkspaceTab } from '@shared/types/sessionWorkspace';

export const ContextPanelHostContext = createContext<((toolName: string) => string) | null>(null);

export function useToolLabel() {
  const label = useContext(ContextPanelHostContext);
  if (!label) throw new Error('The context panel requires ContextPanelProvider');
  return label;
}

/** Use a configured or built-in display name for the Agent recorded on a request. */
export function useContextAgentName(): (id: string | null) => string | undefined {
  const definitions = useAppSettingsStore((state) => state.settings.agents.definitions);
  return useCallback(
    (id) => (id ? (definitions.find((agent) => agent.id === id)?.name ?? AGENT_MODE_MAP[id]?.label) : undefined),
    [definitions],
  );
}

// Workspace persistence records the overview anchor and an optional category destination.
export function contextReportTab(focus: ContextCategoryId | null = null): Extract<WorkspaceTab, { kind: 'context' }> {
  return {
    kind: 'context',
    pages: [
      { kind: 'overview', key: 'overview' },
      { kind: 'composition', key: 'composition', origin: null, focus, request: null },
    ],
  };
}

export function useContextPanelOpener(sessionId: string): (() => void) | undefined {
  const workspace = useWorkspace();
  return workspace?.sessionId === sessionId ? () => workspace.open(contextReportTab()) : undefined;
}
