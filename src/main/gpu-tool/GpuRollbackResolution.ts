import { AppError } from '@shared/errors/appError';
import { revertsIntervention } from './GpuOperationPolicy';
import { outstandingInterventions, gpuExecutionReceipts, receiptsForReplay } from './GpuExecutionReceipts';
import type { GpuOperationDefinition } from './GpuOperationCatalog';
import type { ToolExecutionContext } from '../agent-runtime/agent/AgentTool';

interface GpuOperationRequest {
  operation: string;
  args: Record<string, unknown>;
  experimentId?: string;
}

/**
 * A rollback names the change it reverts by experimentId and replacement_id. The host already knows the outstanding
 * changes on this replay, so when exactly one fits what the caller did give, it completes the rest and says so;
 * when several fit, the refusal lists them. Signing still verifies the pair against the signed intervention.
 */
export function completeRollbackRequest<T extends GpuOperationRequest>(
  request: T,
  context: ToolExecutionContext,
): { request: T; note?: string } {
  const binding = context.gpuBinding;
  const definitions = (binding?.definitions ?? []) as readonly GpuOperationDefinition[];
  const definition = definitions.find((item) => item.name === request.operation);
  const replacementId = typeof request.args.replacement_id === 'string' ? request.args.replacement_id : undefined;
  if (definition?.evidence_kind !== 'rollback' || !binding?.identity || (request.experimentId && replacementId))
    return { request };
  const changes = outstandingInterventions(receiptsForReplay(gpuExecutionReceipts, binding.identity)).filter(
    (change) => {
      const changeDefinition = definitions.find((item) => item.name === change.operation);
      return (
        (!request.experimentId || change.experimentId === request.experimentId) &&
        (!replacementId || change.evidence.replacementId === replacementId) &&
        changeDefinition !== undefined &&
        revertsIntervention(definition, changeDefinition)
      );
    },
  );
  if (changes.length === 0) return { request };
  if (changes.length > 1)
    throw new AppError(
      'GPU_EVIDENCE_INVALID',
      `${request.operation} needs experimentId and args.replacement_id of the change to revert, and ${changes.length} outstanding changes on this replay fit: ` +
        changes
          .map((change) => `experimentId=${change.experimentId} replacement_id=${change.evidence.replacementId}`)
          .join('; ') +
        '. Repeat the call with one pair.',
    );
  const [change] = changes;
  return {
    request: {
      ...request,
      experimentId: change!.experimentId,
      args: { ...request.args, replacement_id: change!.evidence.replacementId },
    },
    note: `Rollback completed from the only outstanding change on this replay that it reverts: experimentId=${change!.experimentId}, replacement_id=${change!.evidence.replacementId}.`,
  };
}
