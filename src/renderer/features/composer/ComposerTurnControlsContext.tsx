import { createContext, useContext, type ReactNode } from 'react';
import { TurnControlsReaderContext } from '../../hooks/turnControlsReaderContext';
import { useTurnControls } from './useTurnControls';
import type { SessionRecord } from '@shared/types/session';

const Context = createContext<ReturnType<typeof useTurnControls> | null>(null);

/** One owner survives switching between the editor and a plan review revision. */
export function ComposerTurnControlsProvider({
  agentId,
  currentSession,
  children,
}: {
  agentId: string;
  currentSession: SessionRecord | null;
  children: ReactNode;
}) {
  const controls = useTurnControls(agentId, currentSession);
  return (
    <TurnControlsReaderContext.Provider value={controls.getTurnControls}>
      <Context.Provider value={controls}>{children}</Context.Provider>
    </TurnControlsReaderContext.Provider>
  );
}

export function useComposerTurnControls() {
  const controls = useContext(Context);
  if (!controls) throw new Error('Composer controls require ComposerTurnControlsProvider');
  return controls;
}
