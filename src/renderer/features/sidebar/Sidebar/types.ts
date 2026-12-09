import { useSessionStore } from '../../../stores/sessionStore';
import type { ProjectRecord, SessionRecord } from '@shared/types/session';
import type { CaptureDescriptor } from '@shared/types/session';
import type { RightRailTarget } from '../../../stores/projectStore';
import type { MenuItem } from '../../../ui/Menu';
import type { RefObject } from 'react';

export type { RightRailTarget };

export interface SessionRenamePopoverState {
  session: SessionRecord;
  x: number;
  y: number;
  titleDraft: string;
}

export interface SidebarRowMenuController {
  active: { kind: 'project' | 'session'; id: string } | null;
  setActive: (active: SidebarRowMenuController['active']) => void;
  projectItems: (project: ProjectRecord, trigger: RefObject<HTMLButtonElement | null>) => MenuItem[];
  sessionItems: (session: SessionRecord, trigger: RefObject<HTMLButtonElement | null>) => MenuItem[];
}

export interface ProjectRenamePopoverState {
  project: ProjectRecord;
  x: number;
  y: number;
  titleDraft: string;
}

export interface LoadSessionsOptions {
  preferredSessionId?: string | null;
  autoSelectSession?: boolean;
  rightRailTarget?: RightRailTarget;
  requestId?: number;
  rollbackState?: SelectionSnapshot;
}

export interface LoadProjectsOptions {
  autoSelectSession?: boolean;
  rightRailTarget?: RightRailTarget;
  requestId?: number;
  onProjectsListed?: () => void;
}

export interface SelectSessionOptions {
  optimisticSession?: SessionRecord;
  requestId?: number;
  rollbackState?: SelectionSnapshot;
}

export interface SelectionSnapshot {
  currentProject: ProjectRecord | null;
  currentSessionId: string | null;
  rightRailTarget: RightRailTarget;
  currentRun: ReturnType<typeof useSessionStore.getState>['currentRun'];
  captures: CaptureDescriptor[];
}
