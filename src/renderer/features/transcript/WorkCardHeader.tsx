import React from 'react';
import { Chevron } from '../../ui/Chevron';
import { PlainButton } from '../../ui/PlainButton';
import { WorkRowTitle } from './WorkRowTitle';

interface WorkCardHeadingProps {
  icon: React.ReactNode;
  title: string;
  titleContent?: React.ReactNode;
  titleMeta?: React.ReactNode;
  status?: React.ReactNode;
  duration?: string;
  /** A quick, finished step: its duration waits for hover or focus instead of standing in every line. */
  quietDuration?: boolean;
  preview?: React.ReactNode;
  trailingPreview?: React.ReactNode;
}

/** The header geometry both card headers share: icon and title, status and duration, a preview under the title. */
const WorkCardHeading: React.FC<WorkCardHeadingProps & { caret?: React.ReactNode }> = ({
  icon,
  title,
  titleContent,
  titleMeta,
  status,
  duration,
  quietDuration = false,
  preview,
  trailingPreview,
  caret,
}) => (
  <>
    <span className="work-process-tool-card-header" data-work-node-heading>
      <span className="work-process-tool-card-title">
        {icon}
        <WorkRowTitle text={title}>{titleContent}</WorkRowTitle>
        {titleMeta}
      </span>
      <span className="work-process-tool-card-meta">
        {status}
        {duration ? <span className={`work-card-duration${quietDuration ? ' is-quiet' : ''}`}>{duration}</span> : null}
        {caret}
      </span>
    </span>
    {preview ? (
      <span className="work-card-preview">
        {preview}
        {trailingPreview ? <span className="work-card-preview-trailing">{trailingPreview}</span> : null}
      </span>
    ) : null}
  </>
);

/** Shared tool-card geometry; callers own identity, state and disclosure. */
export const WorkCardHeader: React.FC<
  WorkCardHeadingProps & {
    expanded?: boolean;
    disabled?: boolean;
    onClick: React.MouseEventHandler<HTMLButtonElement>;
    controls?: string;
  }
> = ({ expanded, disabled, onClick, controls, ...heading }) => (
  <PlainButton
    className={`work-card-trigger${heading.preview ? ' has-preview' : ''}`}
    onClick={onClick}
    aria-expanded={expanded}
    aria-controls={controls}
    disabled={disabled}
  >
    <WorkCardHeading
      {...heading}
      caret={expanded !== undefined ? <Chevron open={expanded} size={12} className="work-process-row-caret" /> : null}
    />
  </PlainButton>
);

/**
 * The same header geometry for a card that does not open (an ask, a recorded decision): no button, so nothing reads
 * as an action that cannot be taken. A preview hangs from the title column as on the opening header.
 */
export const WorkCardStaticHeader: React.FC<WorkCardHeadingProps> = (heading) => (
  <div className={`work-card-trigger is-static${heading.preview ? ' has-preview' : ''}`}>
    <WorkCardHeading {...heading} />
  </div>
);
