import type { TaskRecord } from './TaskContracts';
import type { ProjectedTaskItem } from './taskProjection';

/** One Task write, named by the store it landed in and by the execution scope whose turn made it. */
export interface TaskChange {
  /** The store's announced scope (`TaskStore.changeScope`): the owning session, or an unowned child's scope. */
  scope: string;
  /** The execution scope that wrote: the store's scope unless a delegated child wrote into its owner's store. */
  origin: string;
  type: 'created' | 'updated';
  task: TaskRecord;
  /** The store's tasks right after this write, read on first ask and shared by every listener. */
  snapshot(): Promise<ProjectedTaskItem[]>;
}

/**
 * Runs inside the writing registry's store lock, before the write returns: a listener schedules or forwards, and
 * never writes Tasks or takes that store's lock itself.
 */
export type TaskChangeListener = (change: TaskChange) => void | Promise<void>;

const listeners = new Set<TaskChangeListener>();

/**
 * Every Task write in this process reaches these listeners, whichever registry instance made it: a delegated child's
 * settlement, a direct-turn settle or a plan approval announces itself the same way a Task tool call does. The agent
 * runtime registers its listeners once at startup; the tasks layer does not know who listens.
 */
export function addTaskChangeListener(listener: TaskChangeListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function announceTaskChange(
  change: Omit<TaskChange, 'snapshot'>,
  readSnapshot: () => Promise<ProjectedTaskItem[]>,
): Promise<void> {
  if (listeners.size === 0) return;
  let snapshot: Promise<ProjectedTaskItem[]> | undefined;
  const event: TaskChange = { ...change, snapshot: () => (snapshot ??= readSnapshot()) };
  for (const listener of listeners) await listener(event);
}
