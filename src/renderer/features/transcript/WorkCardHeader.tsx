import React from 'react';
import { Chevron } from '../../ui/Chevron';
import { PlainButton } from '../../ui/PlainButton';
import { WorkRowTitle } from './WorkRowTitle';

/** Shared tool-card geometry; callers own identity, state and disclosure. */
export const WorkCardHeader: React.FC<{
  icon: React.ReactNode;
  title: string;
  titleContent?: React.ReactNode;
  titleMeta?: React.ReactNode;
  status?: React.ReactNode;
  duration?: string;
  /** A quick, finished step: its duration waits for hover or focus instead of standing in every line. */
  quietDuration?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  onClick: React.MouseEventHandler<HTMLButtonElement>;
  controls?: string;
  preview?: React.ReactNode;
  trailingPreview?: React.ReactNode;
}> = ({
  icon,
  title,
  titleContent,
  titleMeta,
  status,
  duration,
  quietDuration = false,
  expanded,
  disabled,
  onClick,
  controls,
  preview,
  trailingPreview,
}) => (
  <PlainButton
    className={`work-card-trigger${preview ? ' has-preview' : ''}`}
    onClick={onClick}
    aria-expanded={expanded}
    aria-controls={controls}
    disabled={disabled}
  >
    <span className="work-process-tool-card-header" data-work-node-heading>
      <span className="work-process-tool-card-title">
        {icon}
        <WorkRowTitle text={title}>{titleContent}</WorkRowTitle>
        {titleMeta}
      </span>
      <span className="work-process-tool-card-meta">
        {status}
        {duration ? <span className={`work-card-duration${quietDuration ? ' is-quiet' : ''}`}>{duration}</span> : null}
        {expanded !== undefined ? <Chevron open={expanded} size={12} className="work-process-row-caret" /> : null}
      </span>
    </span>
    {preview ? (
      <span className="work-card-preview">
        {preview}
        {trailingPreview ? <span className="work-card-preview-trailing">{trailingPreview}</span> : null}
      </span>
    ) : null}
  </PlainButton>
);
