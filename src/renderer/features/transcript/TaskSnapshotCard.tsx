import React, { useId, useRef } from 'react';
import { TASK_INTERRUPTED_REASONS, TASK_STATUS_REASONS } from '@shared/constants/taskStatusReasons';
import { Reveal } from '../../ui/Reveal';
import { useI18n } from '../../i18n';
import { TaskStatusMarker } from '../../ui/TaskStatusMarker';
import { PlainButton } from '../../ui/PlainButton';
import { Chevron } from '../../ui/Chevron';
import { Icon } from '../../ui/Icon';
import { OverflowFade } from '../../ui/OverflowFade';
import { WorkCardHeader } from './WorkCardHeader';
import { useScopedWorkDisclosure } from './ScopedWorkDisclosure';
import { WorkProcessRailIcon } from './WorkProcessRailIcon';
import type { WorkProcessRow } from './workProcessTypes';

type Snapshot = Extract<WorkProcessRow, { type: 'taskSnapshot' }>;

export const TaskSnapshotCard: React.FC<{ row: Snapshot }> = ({ row }) => {
  const { t } = useI18n();
  const [expanded, toggle] = useScopedWorkDisclosure(`task-snapshot-${row.id}`, true);
  const listId = useId();
  const tasks = useRef(new Map<string, HTMLLIElement>());
  const title =
    row.change === 'created'
      ? t('chat.workProcessTaskSnapshotCreated')
      : row.change === 'updated'
        ? t('chat.workProcessTaskSnapshotUpdated')
        : row.change === 'final'
          ? t('chat.workProcessTaskSnapshotFinal')
          : t('chat.workProcessTaskSnapshotList');
  return (
    <li
      className={`work-process-step is-appear status-${row.status} kind-task-snapshot`}
      data-testid="work-process-task-snapshot"
      data-work-process-block-id={row.id}
    >
      <WorkProcessRailIcon row={row} />
      <div className="work-process-step-content">
        <div className={`work-process-task-snapshot${expanded ? ' is-expanded' : ''}`} data-locate>
          <WorkCardHeader
            onClick={toggle}
            expanded={expanded}
            controls={listId}
            icon={<Icon name="task-list" className="work-process-icon work-process-tool-card-icon" />}
            title={title}
            status={
              <span className="work-process-task-snapshot-count">
                {t('chat.workProcessTaskSnapshotCount', { completed: row.completed, total: row.total })}
              </span>
            }
          />
          <Reveal open={expanded}>
            <ul
              id={listId}
              className="work-process-task-snapshot-list"
              data-number-digits={String(Math.max(...row.items.map((item) => item.number))).length}
            >
              {row.items.map((item) => (
                <SnapshotTask key={item.taskId} row={row} item={item} tasks={tasks} />
              ))}
            </ul>
          </Reveal>
        </div>
      </div>
    </li>
  );
};

function SnapshotTask({
  row,
  item,
  tasks,
}: {
  row: Snapshot;
  item: Snapshot['items'][number];
  tasks: React.MutableRefObject<Map<string, HTMLLIElement>>;
}) {
  const { t } = useI18n();
  const [open, toggle] = useScopedWorkDisclosure(`task-detail-${row.id}:${item.taskId}`, false);
  const detailsId = useId();
  const hasDetails = Boolean(item.statusReason || item.waitingOn?.length);
  const expanded = hasDetails && open;
  const state = item.displayState ?? item.status;
  const waiting = item.status === 'pending' && Boolean(item.waitingOn?.length);
  const label = t(waiting ? 'chat.taskWaiting' : `chat.workProcessTaskStatus.${state}`);
  const reasonText = (reason: string) =>
    reason.startsWith('Completion requires revalidation: ')
      ? t(
          reason.includes('The independent review result reference')
            ? 'control.rightRail.tasks.reason.review'
            : 'control.rightRail.tasks.reason.revalidate',
        )
      : reason === TASK_STATUS_REASONS.parentTurnStopped
        ? t('control.rightRail.tasks.reason.parentTurnStopped')
        : reason === TASK_STATUS_REASONS.createdTurnStopped
          ? t('control.rightRail.tasks.reason.createdTurnStopped')
          : Object.values(TASK_INTERRUPTED_REASONS).includes(reason)
            ? t('control.rightRail.tasks.reason.interrupted')
            : reason;
  const numberOf = (taskId: string): number | undefined => {
    const item = row.items.find((candidate) => candidate.taskId === taskId);
    return item?.number;
  };
  const waitText = (wait: NonNullable<(typeof row.items)[number]['waitingOn']>[number]) => {
    const title = wait.title ?? t('chat.taskUntitled');
    const number = wait.number ?? numberOf(wait.taskId);
    if (wait.reason === 'missing' || number === undefined) return t(`chat.taskDependency.${wait.reason}`, { title });
    return t(`chat.taskDependency.${wait.reason}Numbered`, { number, title });
  };

  const summary = (
    <>
      <span className="work-process-task-snapshot-mark">
        <TaskStatusMarker status={state} label={waiting ? t('chat.taskWaitingDependencies') : label} />
      </span>
      <span className="work-process-task-snapshot-number">{item.number}</span>
      <span className="work-process-task-snapshot-title">
        {expanded ? item.title : <OverflowFade text={item.title} focusOnOverflow={!hasDetails} />}
      </span>
      <span className="work-process-task-snapshot-state" aria-hidden="true">
        {label}
      </span>
      {hasDetails && <Chevron open={expanded} size={12} />}
    </>
  );
  return (
    <li
      data-locate
      ref={(node) => {
        if (node) tasks.current.set(item.taskId, node);
        else tasks.current.delete(item.taskId);
      }}
      className={`work-process-task-snapshot-item task-${state}`}
      data-work-process-task-id={item.taskId}
      data-work-process-task-status={item.status}
      tabIndex={-1}
    >
      {hasDetails ? (
        <PlainButton
          className="work-process-task-snapshot-row"
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
          onClick={toggle}
        >
          {summary}
        </PlainButton>
      ) : (
        <div className="work-process-task-snapshot-row">{summary}</div>
      )}
      <Reveal open={expanded}>
        <div id={detailsId} className="work-process-task-snapshot-details">
          {item.statusReason ? (
            <p className="work-process-task-snapshot-reason">{reasonText(item.statusReason)}</p>
          ) : null}
          {item.waitingOn?.map((wait) =>
            wait.reason !== 'missing' && numberOf(wait.taskId) !== undefined ? (
              <PlainButton
                key={wait.taskId}
                className="work-process-task-snapshot-wait"
                onClick={() => tasks.current.get(wait.taskId)?.focus()}
              >
                {waitText(wait)}
              </PlainButton>
            ) : (
              <p className="work-process-task-snapshot-wait" key={wait.taskId}>
                {waitText(wait)}
              </p>
            ),
          )}
        </div>
      </Reveal>
    </li>
  );
}
