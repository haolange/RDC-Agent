import React from 'react';
import { EmptyState } from '../../ui/EmptyState';
import { RightRailEmptyVisual } from './RightRailEmptyVisuals';
import { TaskSteps } from './RightRailTaskList';

/** No plan yet: three empty circles stand where the steps will appear, as in Claude's Progress card. */
const PLACEHOLDER_STEPS = ['placeholder', 'placeholder', 'placeholder'] as const;

export type RightRailEmptyKind = 'tasks' | 'artifacts' | 'outputs' | 'context' | 'capture';

export const RightRailEmptyState: React.FC<{ kind: RightRailEmptyKind; copy: string }> = ({ kind, copy }) => (
  <EmptyState
    variant="page"
    className={`right-rail-empty-state kind-${kind}`}
    visual={kind === 'tasks' ? <TaskSteps states={[...PLACEHOLDER_STEPS]} /> : <RightRailEmptyVisual kind={kind} />}
    title={copy}
  />
);

export default RightRailEmptyState;
