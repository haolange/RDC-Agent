import { appPathService } from '../runtime/AppPathService';
import { hookEngine, type HookContext, type HookExecutionResult } from './HookEngine';
import type { HookEvent } from '@shared/types/gpuRuntime';

export async function runRuntimeHooks(
  event: HookEvent,
  context: Omit<HookContext, 'event'>,
): Promise<HookExecutionResult[]> {
  hookEngine.load(appPathService.getUserResourcePaths().hooksPath, context.projectRoot);
  return hookEngine.trigger(event, { ...context, event });
}

export async function dispatchRuntimeHooks(event: HookEvent, context: Omit<HookContext, 'event'>): Promise<boolean> {
  const results = await runRuntimeHooks(event, context);
  return results.every((result) => result.allowed);
}
