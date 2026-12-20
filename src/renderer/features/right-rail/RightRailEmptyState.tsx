import React from 'react';
import { EmptyState } from '../../ui/EmptyState';
import { RightRailEmptyVisual } from './RightRailEmptyVisuals';

export type RightRailEmptyKind = 'tasks' | 'artifacts' | 'outputs' | 'context' | 'capture';

/** An empty card: the outline of the rows it will hold, then one sentence on what will appear there. */
export const RightRailEmptyState: React.FC<{ kind: RightRailEmptyKind; copy: string }> = ({ kind, copy }) => (
  <EmptyState
    variant="page"
    className={`right-rail-empty-state kind-${kind}`}
    visual={<RightRailEmptyVisual kind={kind} />}
    title={copy}
  />
);

export default RightRailEmptyState;
