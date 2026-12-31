import { AppError } from '@shared/errors/appError';
/** All UI and Agent operations for a native context share this queue. */
const queues = new Map<string, Promise<unknown>>();
const locks = new Map<string, Set<string>>();
const listeners = new Set<(sessionId: string) => void>();
const lifecycles = new Map<string, number>();
export function beginGpuLifecycle(sessionId: string): () => void {
  lifecycles.set(sessionId, (lifecycles.get(sessionId) ?? 0) + 1);
  return () => {
    const remaining = (lifecycles.get(sessionId) ?? 1) - 1;
    if (remaining) lifecycles.set(sessionId, remaining);
    else lifecycles.delete(sessionId);
  };
}
export function acquireGpuPreparationLock(sessionId: string, owner: string): void {
  if (lifecycles.has(sessionId)) throw new AppError('GPU_REPLAY_BUSY', 'wait for capture lifecycle completion.');
  setGpuInteractionLock(sessionId, owner, true);
}
export function runGpuOperation<T>(contextId: string, operation: () => Promise<T>): Promise<T> {
  const previous = queues.get(contextId) ?? Promise.resolve();
  const pending = previous.catch(() => undefined).then(operation);
  queues.set(contextId, pending);
  void pending
    .finally(() => {
      if (queues.get(contextId) === pending) queues.delete(contextId);
    })
    .catch(() => undefined);
  return pending;
}
export function setGpuInteractionLock(sessionId: string, owner: string, locked: boolean): void {
  const entries = locks.get(sessionId) ?? new Set<string>();
  if (locked) entries.add(owner);
  else entries.delete(owner);
  if (entries.size) locks.set(sessionId, entries);
  else locks.delete(sessionId);
  for (const listener of listeners) listener(sessionId);
}
/**
 * While a turn waits for the user (ask_user), it drives nothing, so the user may operate the replay it asked about;
 * the returned resume puts the turn's hold back. A turn that holds no lock gets a no-op.
 */
export function suspendGpuInteractionLock(sessionId: string, owner: string): () => void {
  if (!ownsGpuInteractionLock(sessionId, owner)) return () => undefined;
  setGpuInteractionLock(sessionId, owner, false);
  return () => setGpuInteractionLock(sessionId, owner, true);
}
export function getGpuInteractionLock(sessionId: string): string | null {
  return locks.get(sessionId)?.size ? 'agent_running' : null;
}
export function ownsGpuInteractionLock(sessionId: string, turnId: string): boolean {
  return locks.get(sessionId)?.has(turnId) === true;
}
export function subscribeGpuInteractionLock(listener: (sessionId: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
