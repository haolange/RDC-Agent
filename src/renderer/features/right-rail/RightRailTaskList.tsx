import React, { useState } from 'react';
import { useI18n } from '../../i18n';
import { WORK_PROCESS_LOCATE_TASK_EVENT, type WorkProcessTaskLocationRequest } from '../../lib/workProcessTaskLocation';
import { useAppSettingsStore } from '../../stores/appSettingsStore';
import { useModelDisplayLabel } from '../../hooks/useModelDisplayLabel';
import { Reveal } from '../../ui/Reveal';
import { Chevron } from '../../ui/Chevron';
import { TaskStatusMarker } from '../../ui/TaskStatusMarker';
import { PlainButton } from '../../ui/PlainButton';
import type { TaskRailItem } from '@shared/types/trace';
import './RightRailTasks.css';

/** Long lists fold their finished work into one row; short lists stay whole. */
const FOLD_COMPLETED_AFTER = 6;

const focusWorkProcessTask = (taskId: string): void => {
  const candidates: WorkProcessTaskLocationRequest['candidates'] = [];
  document.dispatchEvent(
    new CustomEvent<WorkProcessTaskLocationRequest>(WORK_PROCESS_LOCATE_TASK_EVENT, {
      detail: { taskId, candidates },
    }),
  );
  const latest = candidates
    .sort((left, right) =>
      left.element.compareDocumentPosition(right.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
    )
    .at(-1);
  latest?.reveal();
};

/** Who ran the current execution and how, when that differs from the turn's own direct work: the row's hover text. */
function useExecutionFacts(task: TaskRailItem): string[] {
  const { t } = useI18n();
  const execution = task.execution;
  const agentName = useAppSettingsStore(
    (state) => state.settings.agents.definitions.find((agent) => agent.id === execution?.agentId)?.name,
  );
  const modelLabel = useModelDisplayLabel(execution?.model?.providerId, execution?.model?.modelId);
  if (!execution) return [];
  const delegated = execution.mode !== 'direct';
  return [
    ...(execution.dispatch === 'background' ? [t('control.rightRail.tasks.background')] : []),
    ...(delegated && agentName ? [agentName] : []),
    ...(delegated && modelLabel ? [modelLabel] : []),
  ];
}

const TaskRow: React.FC<{ task: TaskRailItem; locateLabel: string }> = ({ task, locateLabel }) => {
  const { t } = useI18n();
  const facts = useExecutionFacts(task);
  const waiting = task.status === 'pending' && Boolean(task.waitingOn?.length);
  const stateLabel = waiting ? t('chat.taskWaitingDependencies') : t(`chat.workProcessTaskStatus.${task.displayState}`);
  const name = t('chat.taskNumbered', { number: task.number });
  const waitingOn = (task.waitingOn ?? []).flatMap((wait) =>
    wait.number === undefined ? [] : [t('chat.taskNumbered', { number: wait.number })],
  );
  return (
    <div className={`right-rail-task-row status-${task.displayState}`}>
      <PlainButton
        onClick={() => focusWorkProcessTask(task.id)}
        aria-label={`${name} ${task.title} · ${stateLabel} · ${locateLabel}`}
        data-tooltip={[`${name} ${task.title}`, stateLabel, ...waitingOn, ...facts].join(' · ')}
      >
        <TaskStatusMarker status={task.displayState} label={stateLabel} number={task.number} />
        <span className="right-rail-task-title">{task.title}</span>
        <span className="right-rail-task-state" aria-hidden="true">
          {waiting ? t('chat.taskWaiting') : stateLabel}
        </span>
      </PlainButton>
    </div>
  );
};

export const RightRailTaskList: React.FC<{ tasks: TaskRailItem[]; locateLabel: string }> = React.memo(
  ({ tasks, locateLabel }) => {
    const { t } = useI18n();
    const [showCompleted, setShowCompleted] = useState(false);
    const done = tasks.filter((task) => task.status === 'completed').length;
    const foldable = tasks.length > FOLD_COMPLETED_AFTER && done >= 2;
    return (
      <>
        {foldable ? (
          <PlainButton
            className="right-rail-task-fold"
            aria-expanded={showCompleted}
            onClick={() => setShowCompleted(!showCompleted)}
          >
            <Chevron direction="down" open={showCompleted} size={12} />
            <span>
              {t(showCompleted ? 'control.rightRail.tasks.hideCompleted' : 'control.rightRail.tasks.showCompleted', {
                count: done,
              })}
            </span>
          </PlainButton>
        ) : null}
        <ol className="right-rail-tasks">
          {tasks.map((task) => {
            const visible = !foldable || showCompleted || task.status !== 'completed';
            return (
              <li key={task.id} aria-hidden={!visible}>
                <Reveal open={visible}>
                  <TaskRow task={task} locateLabel={locateLabel} />
                </Reveal>
              </li>
            );
          })}
        </ol>
      </>
    );
  },
);
