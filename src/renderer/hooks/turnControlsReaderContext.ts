import { createContext, useContext } from 'react';
import type { ConversationTurnControls } from '@shared/types/modelCapability';

export const TurnControlsReaderContext = createContext<(() => ConversationTurnControls) | null>(null);

export function useTurnControlsReader(): (() => ConversationTurnControls) | null {
  return useContext(TurnControlsReaderContext);
}
