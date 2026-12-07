import { createContext, useContext, useEffect, useLayoutEffect, useRef } from 'react';

/** Opens the context panel of one session straight on its turn-by-turn page. */
export interface ContextPanelOpener {
  sessionId: string;
  openTurns: () => void;
}

/**
 * What the workbench gives the context panel: the name a person reads for a tool, which the transcript owns, and the
 * opener the Composer's panel registers while it is mounted, so a surface's action can open it.
 */
export interface ContextPanelHost {
  toolLabel: (toolName: string) => string;
  opener: ContextPanelOpener | null;
  register: (opener: ContextPanelOpener | null) => void;
}

export const ContextPanelHostContext = createContext<ContextPanelHost | null>(null);

function useHost(): ContextPanelHost {
  const host = useContext(ContextPanelHostContext);
  if (!host) throw new Error('The context panel requires ContextPanelProvider');
  return host;
}

/** A tool's name in the interface language; wire ids never reach the panel. */
export function useToolLabel(): (toolName: string) => string {
  return useHost().toolLabel;
}

/**
 * Opens the session's turn-by-turn usage; absent outside the workbench, while no Composer shows the session's panel, or
 * for a session other than the one it shows.
 */
export function useContextPanelOpener(sessionId: string): (() => void) | undefined {
  const opener = useContext(ContextPanelHostContext)?.opener;
  return opener?.sessionId === sessionId ? opener.openTurns : undefined;
}

/** Registers the panel of `sessionId` as the one surface actions open, for as long as the caller stays mounted. */
export function useRegisterContextPanel(sessionId: string | null, openTurns: () => void): void {
  const { register } = useHost();
  const openRef = useRef(openTurns);
  useLayoutEffect(() => {
    openRef.current = openTurns;
  });
  useEffect(() => {
    if (!sessionId) return undefined;
    register({ sessionId, openTurns: () => openRef.current() });
    return () => register(null);
  }, [register, sessionId]);
}
