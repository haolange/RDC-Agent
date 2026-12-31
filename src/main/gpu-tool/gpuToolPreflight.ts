import { GPU_DISCOVERY_OPERATIONS } from '@shared/constants/gpuDiscoveryOperations';
import { AppError } from '@shared/errors/appError';
import { assertGpuDiscovery, GpuToolInputSchema } from './GpuToolInput';
import {
  assertGpuBindingOwnership,
  authorizeGpuOperation,
  revertsIntervention,
  assertGpuLeaseBinding,
} from './GpuOperationPolicy';
import { gpuDiscoveryView } from './GpuOperationDiscovery';
import { completeRollbackRequest } from './GpuRollbackResolution';
import { gpuExistingOutputFiles } from './gpuOutputFiles';
import { outstandingInterventions, gpuExecutionReceipts, receiptsForReplay } from './GpuExecutionReceipts';
import { gpuDigest, type GpuOperationDefinition } from './GpuOperationCatalog';
import type { ErrorCode } from '@shared/errors/errorCodes';
import type { ToolExecutionContext } from '../agent-runtime/agent/AgentTool';
import type {
  AgentPermissionDecision,
  AgentPermissionDecisionInput,
} from '../agent-runtime/permissions/AgentPermissionPolicy';
/** A revert restores authority already exercised on this exact replay and experiment. */
function restoresOwnChange(
  definition: GpuOperationDefinition,
  args: Record<string, unknown>,
  context: ToolExecutionContext,
  experimentId: string | undefined,
): boolean {
  if (definition.evidence_kind !== 'rollback' || !experimentId || typeof args.replacement_id !== 'string') return false;
  const binding = context.gpuBinding!;
  const receipts = receiptsForReplay(gpuExecutionReceipts, binding.identity!);
  const original = outstandingInterventions(receipts).find(
    (receipt) => receipt.experimentId === experimentId && receipt.evidence.replacementId === args.replacement_id,
  );
  const change = original && binding.definitions.find((item) => item.name === original.operation);
  return !!change && revertsIntervention(definition, change as GpuOperationDefinition);
}

/**
 * What an `external_tool` operation asks to start: the command line the shell deny rules read, and the lines of the
 * approval card. Values are JSON so that none of them can add a line of its own.
 */
function externalCommand(operation: string, args: Record<string, unknown>): { command: string; lines: string[] } {
  const application = args.application as Record<string, unknown> | undefined;
  const program = args.tool ?? application?.executable ?? args.package ?? operation;
  const argv = args.arguments ?? application?.arguments ?? [args.activity, args.activity_arguments];
  const given: unknown[] = ([argv].flat() as unknown[]).filter((value) => value !== undefined);
  const directory = args.working_dir ?? application?.working_dir;
  return {
    command: [program, ...given].map(String).join(' '),
    lines: [
      'Program: ' + JSON.stringify(program),
      'Arguments: ' + JSON.stringify(given),
      directory === undefined ? 'Working directory: default' : 'Working directory: ' + JSON.stringify(directory),
      ...(application?.environment === undefined ? [] : ['Environment: ' + JSON.stringify(application.environment)]),
    ],
  };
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
export function evaluateGpuToolPreflight(
  input: AgentPermissionDecisionInput,
  baseline: AgentPermissionDecision,
): AgentPermissionDecision {
  const parsed = GpuToolInputSchema.safeParse(input.toolCall.arguments);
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
  const operation = 'discovery' in request ? GPU_DISCOVERY_OPERATIONS[request.discovery.kind] : request.operation;
  const decision = { ...baseline, operation, reason: baseline.reason + ' ' + operation + '.' };
  if (!input.executionContext?.gpuBinding)
    return { ...denied('GPU_EXECUTION_DENIED', 'Frozen catalog binding is missing.'), operation };
  try {
    if ('discovery' in request) {
      const visibility = input.tool.spec.capture?.discovery;
      if (!visibility || visibility === 'none') return denied('GPU_EXECUTION_DENIED', 'No catalog access.');
      const binding = input.executionContext.gpuBinding;
      assertGpuLeaseBinding(input.executionContext);
      assertGpuDiscovery(request.discovery, gpuDiscoveryView(binding, request.discovery, visibility));
      return decision;
    }
    if (input.tool.spec.access !== 'execute') {
      assertGpuLeaseBinding(input.executionContext);
      return decision;
    }
    const lease = assertGpuBindingOwnership(input.executionContext);
    const completed = completeRollbackRequest(request, input.executionContext).request;
    const admitted = authorizeGpuOperation(
      completed.operation,
      completed.args,
      input.executionContext,
      lease.runtimeContext.replaySessionId!,
      lease.runtimeContext.captureFileId,
    );
    const protectedPaths = admitted.protectedPaths;
    const overwriteFiles = gpuExistingOutputFiles(admitted.definition, admitted.args);
    const restoresReplacement = restoresOwnChange(
      admitted.definition,
      admitted.args,
      input.executionContext,
      completed.experimentId,
    );
    if (admitted.definition.evidence_kind === 'rollback' && !restoresReplacement)
      return {
        ...denied(
          'GPU_EXECUTION_DENIED',
          'Rollback needs the outstanding signed change on this replay and experiment.',
        ),
        operation,
      };
    const intervention = admitted.definition.evidence_kind === 'intervention';
    const event = admitted.args.event_id;
    const requiresPathGrant = protectedPaths.length > 0 || overwriteFiles.length > 0;
    const external = admitted.definition.effects.includes('external_tool')
      ? externalCommand(completed.operation, admitted.args)
      : null;
    return {
      ...baseline,
      ...(external ? { risk: 'high' as const, hostCommand: external.command } : {}),
      ...(requiresPathGrant ? { action: 'ask_user' as const, risk: 'high' as const } : {}),
      reason: [
        decision.reason,
        ...(external?.lines ?? []),
        ...(typeof event === 'number' ? ['Event: ' + event] : []),
        ...protectedPaths.map((file) => 'Access protected path: ' + file),
        ...overwriteFiles.map((file) => 'Replace existing file: ' + file.path),
      ].join('\n'),
      operation,
      requiresHostChecks: intervention,
      ...(protectedPaths.length ? { gpuProtectedPaths: protectedPaths } : {}),
      ...(overwriteFiles.length ? { gpuOverwriteFiles: overwriteFiles } : {}),
      ...(baseline.action === 'allow' && !requiresPathGrant
        ? {
            gpuAuthorized: {
              operation: completed.operation,
              contextId: lease.contextId,
              leaseVersion: lease.version,
              replaySessionId: lease.runtimeContext.replaySessionId!,
              captureFileId: lease.runtimeContext.captureFileId,
              argsFingerprint: gpuDigest(completed.args),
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
