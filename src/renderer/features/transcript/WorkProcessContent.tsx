import React from 'react';
import { useAppSettingsStore } from '../../stores/appSettingsStore';
import { createWorkProcessRowRenderer } from './workProcessRowRenderer';
import { MeasuredWorkRows } from './MeasuredWorkRows';
import { ScopedWorkDisclosure } from './ScopedWorkDisclosure';
import { WorkProcessViewport } from './WorkProcessViewport';
import { WorkProcessTrackContext } from './WorkProcessRailIcon';
import { firstTrackEvent } from './workProcessTrack';
import { useWorkProcessTrack } from './useWorkProcessTrack';
import { WorkProcessContentContext, type WorkProcessContentProps } from './workProcessContentContext';
import './work-process-track.css';

/** The same process body is used by the parent Working Process and an opened delegation. */
export const WorkProcessContent: React.FC<WorkProcessContentProps> = ({
  presentation,
  sessionId,
  renderToolDiagnostics,
  disclosureScope,
  leadingContent,
  active,
  embedded = false,
  density = 'normal',
}) => {
  const trackRef = React.useRef<HTMLDivElement>(null);
  const firstId = firstTrackEvent(presentation.rows);
  useWorkProcessTrack(trackRef, firstId);
  const renderRow = React.useMemo(
    () => createWorkProcessRowRenderer(sessionId, renderToolDiagnostics, density),
    [sessionId, renderToolDiagnostics, density],
  );
  const preference = useAppSettingsStore((state) => state.settings.appearance.workProcessExpansion);
  if (!presentation.summary && presentation.rows.length === 0) return null;
  const body = (
    <div className={`work-process-body${embedded ? ' is-embedded' : ''}${density === 'compact' ? ' is-compact' : ''}`}>
      {presentation.summary ? <p className="work-process-summary">{presentation.summary}</p> : null}
      <WorkProcessViewport following={active && preference === 'latest'}>
        <WorkProcessContentContext.Provider value={WorkProcessContent}>
          <WorkProcessTrackContext.Provider value={firstId}>
            <div ref={trackRef} className="work-process-track" data-work-track="true">
              {leadingContent ? <div className="work-process-track-leading">{leadingContent}</div> : null}
              {presentation.rows.length > 0 ? (
                <MeasuredWorkRows
                  className="work-process-steps work-process-narrative-stream"
                  rows={presentation.rows}
                  renderRow={renderRow}
                />
              ) : null}
            </div>
          </WorkProcessTrackContext.Provider>
        </WorkProcessContentContext.Provider>
      </WorkProcessViewport>
    </div>
  );
  // The turn's Working supplies its scope above the root disclosure; a delegation brings its own.
  return disclosureScope === undefined ? (
    body
  ) : (
    <ScopedWorkDisclosure scope={disclosureScope}>{body}</ScopedWorkDisclosure>
  );
};
