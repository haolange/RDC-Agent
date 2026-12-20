import React, { useId } from 'react';
import { TASK_INTERRUPTED_REASONS, TASK_STATUS_REASONS } from '@shared/constants/taskStatusReasons';
import { useI18n } from '../../i18n';
import { TaskStatusMarker } from '../../ui/TaskStatusMarker';
import { Icon } from '../../ui/Icon';
import { WorkCardHeader } from './WorkCardHeader';
import { WorkRowTitle } from './WorkRowTitle';
import { useScopedWorkDisclosure } from './ScopedWorkDisclosure';
import { WorkProcessRailIcon } from './WorkProcessRailIcon';
import type { WorkProcessRow } from './workProcessTypes';

export const TaskSnapshotCard: React.FC<{
  row: Extract<WorkProcessRow, { type: 'taskSnapshot' }>;
}> = ({ row }) => {
  const { t } = useI18n();
  const [expanded, toggle] = useScopedWorkDisclosure(`task-snapshot-${row.id}`, true);
  const listId = useId();
  const reasonText = (reason: string) =>
    reason === TASK_STATUS_REASONS.parentTurnStopped
      ? t('control.rightRail.tasks.reason.parentTurnStopped')
      : reason === TASK_STATUS_REASONS.createdTurnStopped
        ? t('control.rightRail.tasks.reason.createdTurnStopped')
        : Object.values(TASK_INTERRUPTED_REASONS).includes(reason)
          ? t('control.rightRail.tasks.reason.interrupted')
          : reason;
  const title =
    row.change === 'created'
      ? t('chat.workProcessTaskSnapshotCreated')
      : row.change === 'updated'
        ? t('chat.workProcessTaskSnapshotUpdated')
        : row.change === 'final'
          ? t('chat.workProcessTaskSnapshotFinal')
          : t('chat.workProcessTaskSnapshotList');
  // A snapshot recorded before Tasks had numbers falls back to its creation position, which is the same number.
  const numberOf = (taskId: string): number | undefined => {
    const item = row.items.find((candidate) => candidate.taskId === taskId);
    return item ? (item.number ?? item.order + 1) : undefined;
  };
  const waitText = (wait: NonNullable<(typeof row.items)[number]['waitingOn']>[number]) => {
    const title = wait.title ?? t('chat.taskUntitled');
    const number = wait.number ?? numberOf(wait.taskId);
    if (wait.reason === 'missing' || number === undefined) return t(`chat.taskDependency.${wait.reason}`, { title });
    return t(`chat.taskDependency.${wait.reason}Numbered`, { number, title });
  };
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
          {expanded ? (
            <ul
              id={listId}
              className="work-process-task-snapshot-list"
              data-number-digits={String(Math.max(...row.items.map((item) => item.number ?? item.order + 1))).length}
            >
              {row.items.map((item) => (
                <li
                  key={item.taskId}
                  className={`work-process-task-snapshot-item task-${item.status}`}
                  data-work-process-task-id={item.taskId}
                  data-work-process-task-status={item.status}
                  tabIndex={-1}
                >
                  <span className="work-process-task-snapshot-mark">
                    <TaskStatusMarker
                      status={item.displayState ?? item.status}
                      label={
                        item.status === 'pending' && item.waitingOn?.length
                          ? t('chat.taskWaitingDependencies')
                          : t(`chat.workProcessTaskStatus.${item.displayState ?? item.status}`)
                      }
                    />
                  </span>
                  <span className="work-process-task-snapshot-number" aria-hidden="true">
                    {item.number ?? item.order + 1}
                  </span>
                  <div className="work-process-task-snapshot-copy">
                    <span className="work-process-task-snapshot-title">
                      <WorkRowTitle text={item.title} wrap />
                    </span>
                    {item.statusReason ? (
                      <p className="work-process-task-snapshot-reason">{reasonText(item.statusReason)}</p>
                    ) : null}
                    {item.waitingOn?.map((wait) => (
                      <p className="work-process-task-snapshot-wait" key={wait.taskId}>
                        {waitText(wait)}
                      </p>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
    </li>
  );
};
