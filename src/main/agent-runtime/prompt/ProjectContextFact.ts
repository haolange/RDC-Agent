/**
 * The project's source index as one short volatile fact of a General or Mission turn, only when the project has shader
 * files or GPU debug labels and the turn can call project_map.
 */

import { projectIndexService, type ProjectIndexService } from '../../project-intelligence/ProjectIndexService';
import { projectContextSummary } from '../../project-intelligence/projectQueries';
import { runtimeLogService } from '../../runtime/RuntimeLogService';
import { applyRuntimeFact } from './RuntimeFactSegment';
import type { PromptPlan } from '@shared/types/gpuRuntime';

const CONTEXT_AGENTS: ReadonlySet<string> = new Set(['general', 'debugger', 'analyzer', 'optimizer']);
/** A first index of a large project outlives this; that turn goes without the fact and the build continues. */
const INDEX_WAIT_MS = 1500;

export interface ProjectContextTurn {
  agentId: string;
  projectRootPath: string | null;
  subagentDepth?: number;
  signal?: AbortSignal;
}

export async function applyProjectContextFact(
  plan: PromptPlan,
  turn: ProjectContextTurn,
  toolNames: readonly string[],
  service: ProjectIndexService = projectIndexService,
): Promise<PromptPlan> {
  if (!turn.projectRootPath || (turn.subagentDepth ?? 0) > 0) return plan;
  if (!CONTEXT_AGENTS.has(turn.agentId) || !toolNames.includes('project_map')) return plan;
  let content: string | null;
  try {
    const index = await service.getWithin(turn.projectRootPath, INDEX_WAIT_MS, turn.signal);
    content = index ? projectContextSummary(index) : null;
  } catch (error) {
    if (turn.signal?.aborted) throw error;
    // The fact is optional context: a project that cannot be indexed still gets its turn, and the log says why.
    runtimeLogService.log({
      scope: 'app',
      namespace: 'context',
      severity: 'warning',
      title: 'Project index unavailable',
      summary: 'The turn runs without the project source summary.',
      raw: { error: error instanceof Error ? error.message : String(error) },
    });
    return plan;
  }
  if (!content) return plan;
  return applyRuntimeFact(plan, { id: 'runtime:project-index', sourcePath: 'runtime://project-index', content });
}
