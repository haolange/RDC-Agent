import React, { useState } from 'react';
import { useI18n } from '../../i18n';
import { WORK_PROCESS_LOCATE_TASK_EVENT, type WorkProcessTaskLocationRequest } from '../../lib/workProcessTaskLocation';
import { useAppSettingsStore } from '../../stores/appSettingsStore';
import { useModelDisplayLabel } from '../../hooks/useModelDisplayLabel';
import { Chevron } from '../../ui/Chevron';
import { Icon } from '../../ui/Icon';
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

type StepState = TaskRailItem['displayState'] | 'placeholder';

/**
 * One circle of the step row: a check when done, a ring with a dot while running (warning or error ring when held
 * up or failed), a plain disc while ahead. Shapes only; the list below names each state.
 */
const StepCircle: React.FC<{ state: StepState }> = ({ state }) => (
  <span className={`right-rail-task-step is-${state.replace('_', '-')}`}>
    {state === 'completed' || state === 'partial' ? <Icon name="check" size={14} /> : null}
  </span>
);

/**
 * The progress of the plan as Claude shows it: one circle per task, joined by short links, in order. The row is the
 * count for assistive tech (a progressbar); the circles themselves are drawing.
 */
export const TaskSteps: React.FC<{ states: StepState[]; done?: number; label?: string }> = ({
  states,
  done,
  label,
}) => (
  <div
    className="right-rail-task-steps"
    {...(label
      ? {
          role: 'progressbar',
          'aria-label': label,
          'aria-valuemin': 0,
          'aria-valuemax': states.length,
          'aria-valuenow': done,
        }
      : { 'aria-hidden': true })}
  >
    {states.map((state, index) => (
      <React.Fragment key={index}>
        {index > 0 ? <span className="right-rail-task-step-link" aria-hidden="true" /> : null}
        <StepCircle state={state} />
      </React.Fragment>
    ))}
  </div>
);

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
    <li className={`right-rail-task-row status-${task.displayState}`}>
      <PlainButton
        onClick={() => focusWorkProcessTask(task.id)}
        aria-label={`${name} ${task.title} · ${locateLabel}`}
        data-tooltip={[`${name} ${task.title}`, stateLabel, ...waitingOn, ...facts].join(' · ')}
      >
        <span className="right-rail-task-mark">
          <TaskStatusMarker status={task.displayState} label={stateLabel} />
        </span>
        <span className="right-rail-task-index" aria-hidden="true">
          {task.number}
        </span>
        <span className="right-rail-task-title">{task.title}</span>
      </PlainButton>
    </li>
  );
};

export const RightRailTaskList: React.FC<{ tasks: TaskRailItem[]; locateLabel: string }> = React.memo(
  ({ tasks, locateLabel }) => {
    const { t } = useI18n();
    const [showCompleted, setShowCompleted] = useState(false);
    const done = tasks.filter((task) => task.status === 'completed').length;
    const foldable = tasks.length > FOLD_COMPLETED_AFTER && done >= 2;
    const visible = foldable && !showCompleted ? tasks.filter((task) => task.status !== 'completed') : tasks;
    return (
      <>
        <TaskSteps
          states={tasks.map((task) => task.displayState)}
          done={done}
          label={t('control.rightRail.tasks.count', { done, total: tasks.length })}
        />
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
          {visible.map((task) => (
            <TaskRow key={task.id} task={task} locateLabel={locateLabel} />
          ))}
        </ol>
      </>
    );
  },
);
