import React from 'react';
import { Icon, type IconName } from '../../ui/Icon';
import { TaskStatusMarker } from '../../ui/TaskStatusMarker';
import type { RightRailEmptyKind } from './RightRailEmptyState';
import './RightRailEmptyVisuals.css';

/** The glyphs of the rows a card will hold, one ghost row each. */
const ROW_ICONS: Record<'artifacts' | 'outputs' | 'context', IconName[]> = {
  artifacts: ['artifact-evidence', 'artifact-report'],
  outputs: ['file', 'file'],
  context: ['nav-skills', 'folder'],
};

const GhostBar = () => <span className="right-rail-ghost-bar" />;

/**
 * A card with nothing yet shows a faint outline of what it will hold, at the rows' real size and across the card's
 * width: numbered nodes for the plan, icon tiles for files and resources, a frame for the capture preview. It is
 * drawing only; the sentence under it says what will appear.
 */
export const RightRailEmptyVisual: React.FC<{ kind: RightRailEmptyKind }> = React.memo(({ kind }) => {
  if (kind === 'capture') {
    return (
      <span className="right-rail-ghost is-frame" aria-hidden="true">
        <Icon name="capture" size={20} />
      </span>
    );
  }
  if (kind === 'tasks') {
    return (
      <span className="right-rail-ghost is-tasks" aria-hidden="true">
        {[1, 2, 3].map((number) => (
          <span className="right-rail-ghost-row" key={number}>
            <TaskStatusMarker status="pending" label="" number={number} />
            <GhostBar />
          </span>
        ))}
      </span>
    );
  }
  return (
    <span className="right-rail-ghost is-rows" aria-hidden="true">
      {ROW_ICONS[kind].map((icon, index) => (
        <span className="right-rail-ghost-row" key={index}>
          <span className="right-rail-ghost-tile">
            <Icon name={icon} size={16} />
          </span>
          <GhostBar />
        </span>
      ))}
    </span>
  );
});
RightRailEmptyVisual.displayName = 'RightRailEmptyVisual';
