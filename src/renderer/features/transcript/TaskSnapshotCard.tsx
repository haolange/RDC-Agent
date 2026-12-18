import React, { useId } from 'react';
import { TASK_INTERRUPTED_REASONS, TASK_STATUS_REASONS } from '@shared/constants/taskStatusReasons';
import { useI18n } from '../../i18n';
import { TaskStatusMarker } from '../../ui/TaskStatusMarker';
import { Chevron } from '../../ui/Chevron';
import { Icon } from '../../ui/Icon';
import { PlainButton } from '../../ui/PlainButton';
import { WorkCardHeader } from './WorkCardHeader';
import { WorkRowTitle } from './WorkRowTitle';
import { useScopedWorkDisclosure } from './ScopedWorkDisclosure';
import { WorkProcessRailIcon } from './WorkProcessRailIcon';
import type { WorkProcessRow } from './workProcessTypes';

type SnapshotItem = Extract<WorkProcessRow, { type: 'taskSnapshot' }>['items'][number];

/** One Task in a card: its numbered node and title, the state it moved to when this card changed it, its reason and
 * what it waits for. */
const TaskSnapshotItem: React.FC<{
  item: SnapshotItem;
  changed: boolean;
  reason?: string;
  waits: { id: string; text: string }[];
}> = ({ item, changed, reason, waits }) => {
  const { t } = useI18n();
  const state = item.displayState ?? item.status;
  const stateLabel =
    item.status === 'pending' && item.waitingOn?.length
      ? t('chat.taskWaitingDependencies')
      : t(`chat.workProcessTaskStatus.${state}`);
  return (
    <li
      className={`work-process-task-snapshot-item task-${item.status}${changed ? ' is-changed' : ''}`}
      data-work-process-task-id={item.taskId}
      data-work-process-task-status={item.status}
      tabIndex={-1}
    >
      <TaskStatusMarker status={state} size="sm" number={item.number ?? item.order + 1} label={stateLabel} />
      <div className="work-process-task-snapshot-copy">
        <span className="work-process-task-snapshot-head">
          <span className="work-process-task-snapshot-title">
            <WorkRowTitle text={item.title} wrap />
          </span>
          {changed ? <span className="work-process-task-snapshot-state">{stateLabel}</span> : null}
        </span>
        {reason ? <p className="work-process-task-snapshot-reason">{reason}</p> : null}
        {waits.map((wait) => (
          <p className="work-process-task-snapshot-wait" key={wait.id}>
            {wait.text}
          </p>
        ))}
      </div>
    </li>
  );
};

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
  // An update leads with what moved; the Tasks it left alone fold into one line that opens them in place.
  const changed = row.change !== 'created' && row.changedTaskIds?.length ? new Set(row.changedTaskIds) : null;
  const [showUnchanged, toggleUnchanged] = useScopedWorkDisclosure(`task-snapshot-unchanged-${row.id}`, false);
  const unchanged = changed ? row.items.filter((item) => !changed.has(item.taskId)).length : 0;
  const shown = changed && !showUnchanged ? row.items.filter((item) => changed.has(item.taskId)) : row.items;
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
            <ul id={listId} className="work-process-task-snapshot-list">
              {shown.map((item) => (
                <TaskSnapshotItem
                  key={item.taskId}
                  item={item}
                  changed={Boolean(changed?.has(item.taskId))}
                  reason={item.statusReason ? reasonText(item.statusReason) : undefined}
                  waits={item.waitingOn?.map((wait) => ({ id: wait.taskId, text: waitText(wait) })) ?? []}
                />
              ))}
              {unchanged ? (
                <li className="work-process-task-snapshot-more">
                  <PlainButton aria-expanded={showUnchanged} onClick={toggleUnchanged}>
                    <Chevron direction="down" open={showUnchanged} size={12} />
                    <span>
                      {showUnchanged
                        ? t('chat.workProcessTaskSnapshotHideUnchanged')
                        : t('chat.workProcessTaskSnapshotUnchanged', { count: unchanged })}
                    </span>
                  </PlainButton>
                </li>
              ) : null}
            </ul>
          ) : null}
        </div>
      </div>
    </li>
  );
};
