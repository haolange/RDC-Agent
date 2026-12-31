import { z } from 'zod';

/**
 * GPU Tool's daemon keeps one worker per backend (public contract, session model): `renderdoc` holds the replay, and
 * `tools` loads no vendor library. Everything main means by "the replay worker" is the `renderdoc` one.
 */
export const GpuWorkerNameSchema = z.enum(['renderdoc', 'tools']);

/** The system operations GPU Tool routes away from the RenderDoc worker; every other system one reports on it. */
const TOOLS_SYSTEM_OPERATIONS: ReadonlySet<string> = new Set([
  'system.get_config',
  'system.set_config',
  'system.set_log_level',
  'system.get_logs',
  'system.get_operation_history',
  'system.list_tools',
  'system.get_tool_graph',
]);

/**
 * Whether the tools worker runs this operation. Its process is not the replay worker, so neither the process identity
 * its result reports nor its failure says anything about the replay.
 */
export function servedByToolsWorker(operation: string): boolean {
  return operation.startsWith('artifact.') || TOOLS_SYSTEM_OPERATIONS.has(operation);
}
