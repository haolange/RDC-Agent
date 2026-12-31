import { z } from 'zod';
import type { GpuOperationDefinition } from './GpuOperationCatalog';

/**
 * GPU Tool's daemon keeps one worker per backend (public contract, session model): `renderdoc` holds the replay, and
 * `tools` loads no vendor library. Everything main means by "the replay worker" is the `renderdoc` one.
 */
export const GpuWorkerNameSchema = z.enum(['renderdoc', 'tools']);

/** Records about live sessions belong to the worker that holds them, though they load no library. */
const SESSION_RECORD_OPERATIONS: ReadonlySet<string> = new Set([
  'session.get_context',
  'session.create_context',
  'session.list_contexts',
  'session.update_context',
  'session.list_sessions',
  'session.clear_context',
  'system.get_runtime_metrics',
  'system.healthcheck',
]);

/**
 * Whether the tools worker runs this operation, by GPU Tool's routing rule over the catalog's `backends`. Its process
 * is not the replay worker, so neither the process identity its result reports nor its failure says anything about the
 * replay. A host without RenderDoc also sends mixed operations there, but it has no replay for that to matter to.
 */
export function servedByToolsWorker(definition: Pick<GpuOperationDefinition, 'name' | 'backends'>): boolean {
  return !definition.backends.includes('renderdoc') && !SESSION_RECORD_OPERATIONS.has(definition.name);
}
