import { createContext, useContext } from 'react';
import type { SessionWorkspace, WorkspaceTab } from '@shared/types/sessionWorkspace';

export interface WorkspaceActions {
  sessionId: string;
  open: (tab: WorkspaceTab) => void;
  close: () => void;
  update: (tab: WorkspaceTab) => void;
  select: (key: string) => void;
  view: (key: string, value: SessionWorkspace['views'][string]) => void;
}
export const WorkspaceContext = createContext<WorkspaceActions | null>(null);
export const useWorkspace = () => useContext(WorkspaceContext);
export const WorkspacePane = createContext<HTMLElement | null>(null);
export const ReadingInTab = createContext(false);
