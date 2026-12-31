import { gpuExecutionReceipts, replayInterventionHistory } from '../gpu-tool/GpuExecutionReceipts';
import { InvestigationError } from './investigationErrors';
import type { GpuExecutionReceipts } from '../gpu-tool/GpuExecutionReceipts';
import type { GpuLeaseIdentity } from '../gpu-tool/GpuTurnBindings';

/** What the host verified about the signed interventions on the writer's replay when a WorldState is written. */
export interface ReplayHostFacts {
  /** Every receipt on the replay verified, so the counts are complete. */
  readable: boolean;
  /** Signed interventions still in effect. */
  activeInterventions: number;
  /** Interventions were signed on this replay and all have been rolled back. */
  rolledBack: boolean;
}

export function replayHostFacts(
  identity: GpuLeaseIdentity,
  store: Pick<GpuExecutionReceipts, 'listEach'> = gpuExecutionReceipts,
): ReplayHostFacts {
  const history = replayInterventionHistory(store, identity);
  return {
    readable: history.unreadableReceipts === 0,
    activeInterventions: history.active,
    rolledBack: history.signed && history.active === 0,
  };
}

const BASELINE_KINDS: ReadonlySet<unknown> = new Set(['baseline', 'restored_baseline']);

/**
 * A WorldState's kind and validity follow the host's facts. With every receipt readable, `unknown` becomes the fact
 * and the result says so; a kind that the presence or absence of an active intervention contradicts is refused with
 * the host state. Unreadable receipts leave the record as written.
 */
export function withHostWorldStateFacts(record: unknown, facts: ReplayHostFacts): { record: unknown; notes: string[] } {
  if (!facts.readable || typeof record !== 'object' || record === null || Array.isArray(record))
    return { record, notes: [] };
  const body = { ...(record as Record<string, unknown>) };
  const active = facts.activeInterventions > 0;
  const hostKind = active ? 'experiment' : facts.rolledBack ? 'restored_baseline' : 'baseline';
  const state = `${facts.activeInterventions} signed intervention(s) in effect on this replay`;
  if ((active && BASELINE_KINDS.has(body.kind)) || (!active && body.kind === 'experiment'))
    throw new InvestigationError(
      'INVESTIGATION_WORLD_STATE_CONFLICT',
      `kind ${String(body.kind)} contradicts the replay: ${state}, so this state is ${hostKind}.`,
    );
  const notes: string[] = [];
  if (body.kind === 'unknown') {
    body.kind = hostKind;
    notes.push(`filled\tkind\t${hostKind} (${state})`);
  }
  if (body.validity === 'unknown') {
    body.validity = 'valid';
    notes.push('filled\tvalidity\tvalid (every signed receipt on this replay verified)');
  }
  return { record: body, notes };
}
