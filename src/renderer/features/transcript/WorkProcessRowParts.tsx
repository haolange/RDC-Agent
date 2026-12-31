import React from 'react';
import { Chevron } from '../../ui/Chevron';
import { Reveal } from '../../ui/Reveal';
import { useI18n } from '../../i18n';
import { CopyDiagnosticsButton } from '../../patterns/CopyDiagnostics';
import { Button } from '../../ui/Button';
import { ActiveSignalText } from '../../ui/ActiveSignalText';
import { Icon } from '../../ui/Icon';
import { PlainButton } from '../../ui/PlainButton';
import { WorkCardHeader } from './WorkCardHeader';
import { getRowStatusLabel } from './workProcessStatus';
import { WorkProcessRailIcon } from './WorkProcessRailIcon';
import {
  CardBody,
  CardInlineSummary,
  FamilyDetail,
  ToolApprovalCallout,
  inlineNeedsFullText,
  inlineSummaryOf,
  type ToolRowModel,
} from './WorkProcessToolCardParts';
import { useScopedWorkDisclosure } from './ScopedWorkDisclosure';
import { usePlanReader } from './PlanReaderHost';
import { isTrackActivity } from './workProcessTrack';
import { toolHeadline } from './workProcessHeadline';
import { useGpuProgressSlots } from './GpuProgressLine';
import type { Translator } from '../../i18n/messages';

const PlanReadAction: React.FC<{ plan: NonNullable<ToolRowModel['planReview']> }> = ({ plan }) => {
  const { t } = useI18n();
  const open = usePlanReader();
  const ref = React.useRef<HTMLButtonElement>(null);
  return (
    <Button
      ref={ref}
      data-plan-id={plan.planId}
      variant="ghost"
      size="sm"
      aria-label={`${t('chat.planReviewReadFull')} · ${plan.title}`}
      onClick={() => {
        ref.current?.focus();
        open(plan);
      }}
    >
      {t('chat.planReviewReadFull')}
    </Button>
  );
};

/** Under a second is the ordinary pace of a step; only a slow, running or failed step keeps its time in view. */
function isQuickStep(row: ToolRowModel): boolean {
  if (row.status !== 'complete' || row.startedAt === undefined || row.completedAt === undefined) return false;
  return row.completedAt - row.startedAt < 1000;
}

function hasToolDetails(row: ToolRowModel, hasDiagnostics: boolean): boolean {
  return (
    hasDiagnostics ||
    Boolean(row.planReview) ||
    Boolean(row.approval) ||
    row.previewLines.length > 0 ||
    Boolean(row.bodyLines?.length) ||
    inlineNeedsFullText(inlineSummaryOf(row)) ||
    Boolean(row.hookDiagnostics?.length) ||
    Boolean(row.commandText) ||
    Boolean(row.pathChip) ||
    Boolean(row.chips?.length) ||
    Boolean(row.imagePreviews?.length) ||
    Boolean(row.webPages?.length) ||
    (row.family === 'file' && Boolean(row.target))
  );
}

// Reviews and failed web reads already state their outcome in the heading.
function toolStatusLabel(row: ToolRowModel, t: Translator) {
  if (
    row.status === 'complete' ||
    row.webPages?.[0]?.failure ||
    (row.approval && row.approval.status !== 'approved') ||
    (row.planReview && row.status !== 'error')
  )
    return '';
  return getRowStatusLabel(row.status, t);
}

function approvalSummary(approval: ToolRowModel['approval'], headline: string) {
  if (!approval || approval.status === 'approved') return '';
  return [approval.verb !== headline ? approval.verb : '', approval.message].filter(Boolean).join(' · ');
}
const awaitsNestedApproval = (row: ToolRowModel): boolean =>
  Boolean(row.nestedRows?.some((item) => item.approval?.status === 'pending'));

/** A step that made calls of its own says how many, and how many failed, on its line. */
function withNestedCount(row: ToolRowModel, summary: ReturnType<typeof inlineSummaryOf>, t: Translator) {
  if (!row.nestedRows) return summary;
  const failed = row.nestedRows.filter((item) => item.status === 'error').length;
  const count = t(failed ? 'chat.nestedCallsWithFailures' : 'chat.nestedCalls', {
    count: row.nestedRows.length,
    failed,
  });
  // The count leads: a long description is what clips.
  return { text: summary ? `${count} · ${summary.text}` : count, code: false };
}

interface ToolDetailsProps {
  row: ToolRowModel;
  diagnosticsAction?: React.ReactNode;
}

function ToolDetails({
  row,
  diagnosticsAction,
  diagnostics = row.diagnostics,
}: ToolDetailsProps & { diagnostics?: ToolRowModel['diagnostics'] }) {
  const { t } = useI18n();
  const approval = row.family === 'web' && row.approval?.status === 'approved' ? undefined : row.approval;
  const inlineSummary = inlineSummaryOf(row);
  return (
    <div className="work-process-tool-card-expand">
      {approval ? <ToolApprovalCallout approval={approval} /> : null}
      {row.planReview ? <PlanReadAction plan={row.planReview} /> : null}
      {inlineSummary && inlineNeedsFullText(inlineSummary) ? (
        <p className="work-process-tool-card-caption">{inlineSummary.text}</p>
      ) : null}
      <FamilyDetail row={row} />
      {row.hookDiagnostics?.length ? (
        <div className="work-process-tool-hook-details" aria-label={t('chat.workProcessHookDiagnostics')}>
          <span className="work-process-tool-detail-heading">{t('chat.workProcessHookDiagnostics')}</span>
          <ul>
            {row.hookDiagnostics.map((diagnostic) => (
              <li key={diagnostic.id} className={`severity-${diagnostic.severity}`}>
                {diagnostic.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {diagnosticsAction ??
        (diagnostics ? <CopyDiagnosticsButton facts={diagnostics} testId="work-process-tool-diagnostics" /> : null)}
    </div>
  );
}

type ToolRowProps = ToolDetailsProps & {
  density?: 'normal' | 'compact';
  /** The group owns the overview. Web reads open directly to their source and receipt. */
  grouped?: boolean;
  /** Steps of the calls this call made. */
  nested?: React.ReactNode;
};
export const ToolRow: React.FC<ToolRowProps> = (props) =>
  props.grouped && props.row.family === 'web' ? (
    <li className="work-process-web-read">
      <RecoveryLine recovery={props.row.recovery} />
      <ToolDetails row={props.row} diagnosticsAction={props.diagnosticsAction} />
    </li>
  ) : (
    <ToolCard {...props} />
  );

const ToolCard: React.FC<ToolRowProps> = ({ row, diagnosticsAction, density = 'normal', grouped = false, nested }) => {
  const { t } = useI18n();
  const statusLabel = toolStatusLabel(row, t);
  const progress = useGpuProgressSlots(row.id, row.status === 'running');
  const diagnostics = progress.facts ? [...(row.diagnostics ?? []), ...progress.facts] : row.diagnostics;
  const canExpand = hasToolDetails(row, Boolean(diagnostics || diagnosticsAction));
  const web = row.family === 'web';

  const diagnosticCaption = row.diagnosticCaption?.trim() || '';
  const hasDiagnostic = row.status === 'error' && Boolean(diagnosticCaption);
  const hookAttention =
    row.hookDiagnostics?.find((diagnostic) => diagnostic.severity === 'error') ??
    row.hookDiagnostics?.find((diagnostic) => diagnostic.severity === 'warning');
  // Collapsed by default — including while running — so live CoT stays quiet;
  // users expand individual cards for detail and diagnostic actions.
  // A nested call waiting for the user opens its parent: the request must not sit behind a closed step.
  const [expanded, toggleDisclosure] = useScopedWorkDisclosure(`tool-${row.id}`, awaitsNestedApproval(row));
  const verbLabel = toolHeadline(row, t);
  const approvalAttention = approvalSummary(row.approval, verbLabel);
  const isBackgroundWait = row.toolName === 'background_wait';
  const compact = density === 'compact' || isBackgroundWait;
  const inlineSummary = withNestedCount(row, inlineSummaryOf(row), t);

  const toggleExpanded = (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (!canExpand) return;
    toggleDisclosure();
  };

  return (
    <li
      className={`work-process-step is-appear status-${row.status} ${web ? 'kind-web' : 'kind-tool'} family-${row.family}${compact ? ' is-compact-tool' : ''}`}
      data-testid="work-process-tool-call"
    >
      <WorkProcessRailIcon row={row} />
      <div className="work-process-step-content">
        <div
          className={`work-process-tool-card status-${row.status}${expanded ? ' is-expanded' : ''}${canExpand ? ' is-expandable' : ''}${compact ? ' is-compact' : ''}${isBackgroundWait ? ' is-background-wait' : ''}`}
          data-testid="work-process-tool-card"
          data-family={row.family}
          data-locate={canExpand || undefined}
        >
          <WorkCardHeader
            onClick={toggleExpanded}
            expanded={canExpand ? expanded : undefined}
            disabled={!canExpand}
            duration={web ? undefined : row.duration}
            quietDuration={isQuickStep(row)}
            title={verbLabel}
            titleMeta={!isBackgroundWait || expanded ? <CardInlineSummary summary={inlineSummary} /> : null}
            icon={<Icon name={row.icon} className="work-process-icon work-process-tool-card-icon" />}
            titleContent={
              <ActiveSignalText active={isTrackActivity(row)} tone="info">
                {verbLabel}
              </ActiveSignalText>
            }
            status={
              statusLabel && statusLabel !== verbLabel ? (
                <span className={row.status === 'error' ? 'work-process-tool-status-error' : undefined}>
                  {statusLabel}
                </span>
              ) : null
            }
            preview={progress.line}
          />

          {(!isBackgroundWait || expanded) && !grouped ? <CardBody row={row} /> : null}

          {hasDiagnostic ? (
            <PlainButton
              className={`work-process-tool-diagnostic${expanded ? ' is-open' : ''}`}
              data-testid="work-process-tool-diagnostic"
              aria-expanded={expanded}
              data-tooltip={t(expanded ? 'chat.workProcessHideDiagnostic' : 'chat.workProcessShowDiagnostic')}
              onClick={toggleExpanded}
            >
              <span className="work-process-tool-diagnostic-text">{diagnosticCaption}</span>
              {canExpand ? <Chevron open={expanded} size={12} /> : null}
            </PlainButton>
          ) : null}

          <RecoveryLine recovery={row.recovery} />

          {hookAttention && !expanded ? (
            <div className={`work-process-tool-hook-attention severity-${hookAttention.severity}`}>
              {hookAttention.message}
            </div>
          ) : null}

          {!expanded && approvalAttention && !hasDiagnostic ? (
            <p className="work-process-tool-approval-attention">{approvalAttention}</p>
          ) : null}

          <Reveal open={expanded}>
            {nested ? <ol className="work-process-steps work-process-read-members">{nested}</ol> : null}
            <ToolDetails row={row} diagnosticsAction={diagnosticsAction} diagnostics={diagnostics} />
          </Reveal>
        </div>
      </div>
    </li>
  );
};

export type { ToolRowModel };

/** The host's recovery of the replay this call left isolated, as one sentence under the card header. */
function RecoveryLine({ recovery }: { recovery: ToolRowModel['recovery'] }) {
  if (!recovery) return null;
  return (
    <p className={`work-process-tool-recovery is-${recovery.tone}`} role="status">
      {recovery.text}
    </p>
  );
}
