import { RDC_DISCOVERY_OPERATIONS } from '@shared/constants/rdcDiscoveryOperations';
import { AppError } from '@shared/errors/appError';
import { assertRdcDiscovery, RdcToolInputSchema } from './RdcToolInput';
import {
  assertRdcBindingOwnership,
  authorizeRdcOperation,
  revertsIntervention,
  assertRdcLeaseBinding,
} from './RdcOperationPolicy';
import { rdcDiscoveryView } from './RdcOperationDiscovery';
import { completeRollbackRequest } from './RdcRollbackResolution';
import { rdcExistingOutputFiles } from './rdcOutputFiles';
import { outstandingInterventions, rdcExecutionReceipts, receiptsForReplay } from './RdcExecutionReceipts';
import { rdcDigest, type RdcOperationDefinition } from './RdcOperationCatalog';
import type { ErrorCode } from '@shared/errors/errorCodes';
import type { ToolExecutionContext } from '../agent-runtime/agent/AgentTool';
import type {
  AgentPermissionDecision,
  AgentPermissionDecisionInput,
} from '../agent-runtime/permissions/AgentPermissionPolicy';
/** A revert restores authority already exercised on this exact replay and experiment. */
function restoresOwnChange(
  definition: RdcOperationDefinition,
  args: Record<string, unknown>,
  context: ToolExecutionContext,
  experimentId: string | undefined,
): boolean {
  if (definition.evidence_kind !== 'rollback' || !experimentId || typeof args.replacement_id !== 'string') return false;
  const binding = context.rdcBinding!;
  const receipts = receiptsForReplay(rdcExecutionReceipts, binding.identity!);
  const original = outstandingInterventions(receipts).find(
    (receipt) => receipt.experimentId === experimentId && receipt.evidence.replacementId === args.replacement_id,
  );
  const change = original && binding.definitions.find((item) => item.name === original.operation);
  return !!change && revertsIntervention(definition, change as RdcOperationDefinition);
}

function denied(code: ErrorCode, reason: string): AgentPermissionDecision {
  return { action: 'deny', code, reason, risk: 'high', temporaryPathRoots: [] };
}

/** A failure of the call's own text (an unknown operation, a malformed payload) is an argument error, not a denial. */
function refusal(error: unknown): AgentPermissionDecision {
  if (!(error instanceof AppError))
    return denied('TOOL_PERMISSION_DENIED', error instanceof Error ? error.message : String(error));
  const decision = denied(error.code, error.detail);
  return error.code === 'TOOL_ARGUMENTS_INVALID' ? { ...decision, argumentError: error } : decision;
}

/** This boundary can reject a request or require a specific path grant. It never lowers the instance baseline. */
export function evaluateRdcToolPreflight(
  input: AgentPermissionDecisionInput,
  baseline: AgentPermissionDecision,
): AgentPermissionDecision {
  const parsed = RdcToolInputSchema.safeParse(input.toolCall.arguments);
  if (!parsed.success) return refusal(new AppError('TOOL_ARGUMENTS_INVALID', parsed.error.message));
  const request = parsed.data;
  if ('action' in request) {
    return {
      ...baseline,
      operation: request.action,
      reason: baseline.reason + ' ' + request.action + '.',
      requiresHostChecks: request.action.startsWith('capture_'),
    };
  }
  const operation = 'discovery' in request ? RDC_DISCOVERY_OPERATIONS[request.discovery.kind] : request.operation;
  const decision = { ...baseline, operation, reason: baseline.reason + ' ' + operation + '.' };
  if (!input.executionContext?.rdcBinding)
    return { ...denied('RDC_EXECUTION_DENIED', 'Frozen catalog binding is missing.'), operation };
  try {
    if ('discovery' in request) {
      const visibility = input.tool.spec.capture?.discovery;
      if (!visibility || visibility === 'none') return denied('RDC_EXECUTION_DENIED', 'No catalog access.');
      const binding = input.executionContext.rdcBinding;
      assertRdcLeaseBinding(input.executionContext);
      assertRdcDiscovery(request.discovery, rdcDiscoveryView(binding, request.discovery, visibility));
      return decision;
    }
    if (input.tool.spec.access !== 'execute') {
      assertRdcLeaseBinding(input.executionContext);
      return decision;
    }
    const lease = assertRdcBindingOwnership(input.executionContext);
    const completed = completeRollbackRequest(request, input.executionContext).request;
    const admitted = authorizeRdcOperation(
      completed.operation,
      completed.args,
      input.executionContext,
      lease.runtimeContext.replaySessionId!,
      lease.runtimeContext.captureFileId,
    );
    const protectedPaths = admitted.protectedPaths;
    const overwriteFiles = rdcExistingOutputFiles(admitted.definition, admitted.args);
    const restoresReplacement = restoresOwnChange(
      admitted.definition,
      admitted.args,
      input.executionContext,
      completed.experimentId,
    );
    if (admitted.definition.evidence_kind === 'rollback' && !restoresReplacement)
      return {
        ...denied(
          'RDC_EXECUTION_DENIED',
          'Rollback needs the outstanding signed change on this replay and experiment.',
        ),
        operation,
      };
    const intervention = admitted.definition.evidence_kind === 'intervention';
    const event = admitted.args.event_id;
    const requiresPathGrant = protectedPaths.length > 0 || overwriteFiles.length > 0;
    return {
      ...baseline,
      ...(requiresPathGrant ? { action: 'ask_user' as const, risk: 'high' as const } : {}),
      reason: [
        decision.reason,
        ...(typeof event === 'number' ? ['Event: ' + event] : []),
        ...protectedPaths.map((file) => 'Access protected path: ' + file),
        ...overwriteFiles.map((file) => 'Replace existing file: ' + file.path),
      ].join('\n'),
      operation,
      requiresHostChecks: intervention,
      ...(protectedPaths.length ? { rdcProtectedPaths: protectedPaths } : {}),
      ...(overwriteFiles.length ? { rdcOverwriteFiles: overwriteFiles } : {}),
      ...(baseline.action === 'allow' && !requiresPathGrant
        ? {
            rdcAuthorized: {
              operation: completed.operation,
              contextId: lease.contextId,
              leaseVersion: lease.version,
              replaySessionId: lease.runtimeContext.replaySessionId!,
              captureFileId: lease.runtimeContext.captureFileId,
              argsFingerprint: rdcDigest(completed.args),
              definition: admitted.definition,
              args: admitted.args,
              protectedPaths: admitted.protectedPaths,
              syncFastPath: true,
            },
          }
        : {}),
    };
  } catch (error) {
    return { ...refusal(error), operation };
  }
}
