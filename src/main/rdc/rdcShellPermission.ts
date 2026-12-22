import { RDC_DISCOVERY_OPERATIONS } from '@shared/constants/rdcDiscoveryOperations';
import { AppError } from '@shared/errors/appError';
import { assertRdcDiscovery, parseShellRdcInput } from './RdcShellInput';
import {
  assertRdcBindingOwnership,
  authorizeRdcOperation,
  revertsIntervention,
  rdcToolRisk,
} from './RdcOperationPolicy';
import { rdcCatalogView } from './RdcOperationDiscovery';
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
import type { AgentAccessCeiling } from '@shared/types/agentManifest';
import type { AgentPermissionMode } from '@shared/types/settings';

function request(
  mode: AgentPermissionMode,
  reason: string,
  risk: AgentPermissionDecision['risk'],
  routine = false,
): AgentPermissionDecision {
  if (mode === 'auto-review') return { action: 'auto_review', reason, risk, temporaryPathRoots: [] };
  if (routine) return { action: 'allow', reason, risk, temporaryPathRoots: [] };
  return { action: 'ask_user', reason, risk, temporaryPathRoots: [] };
}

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
  return error.code === 'TOOL_ARGUMENTS_INVALID' || error.code === 'SHELL_INPUT_INVALID'
    ? { ...decision, argumentError: error }
    : decision;
}

export function evaluateRdcShellBaseline(
  input: AgentPermissionDecisionInput,
  mode: AgentPermissionMode,
  ceiling: AgentAccessCeiling,
  checkDenial: (operation: string) => AgentPermissionDecision | undefined,
): AgentPermissionDecision {
  let rdcRequest;
  try {
    rdcRequest = parseShellRdcInput(input.toolCall.arguments);
  } catch (error) {
    const argumentError =
      error instanceof AppError
        ? error
        : new AppError('SHELL_INPUT_INVALID', error instanceof Error ? error.message : String(error));
    return { ...denied(argumentError.code, argumentError.detail), argumentError };
  }
  if (!rdcRequest) return refusal(new AppError('SHELL_INPUT_INVALID', 'shell.rdc payload is missing.'));
  const operation =
    'discovery' in rdcRequest ? RDC_DISCOVERY_OPERATIONS[rdcRequest.discovery.kind] : rdcRequest.operation;
  const blocked = checkDenial(operation);
  if (blocked) return blocked;
  if (ceiling !== 'full')
    return { ...denied('RDC_EXECUTION_DENIED', 'native RDC execution requires a full access ceiling.'), operation };
  if ('discovery' in rdcRequest) {
    if (!input.executionContext)
      return { ...denied('RDC_EXECUTION_DENIED', 'frozen catalog binding is missing.'), operation };
    try {
      assertRdcBindingOwnership(input.executionContext);
      assertRdcDiscovery(rdcRequest.discovery, rdcCatalogView(input.executionContext.rdcBinding!));
    } catch (error) {
      return { ...refusal(error), operation };
    }
    return {
      ...request(mode, 'Read the frozen RDC catalog.', 'low', true),
      operation,
      permissionHint: 'readonly',
    };
  }
  if (!input.executionContext)
    return { ...denied('RDC_EXECUTION_DENIED', 'native execution context is missing.'), operation };
  try {
    const lease = assertRdcBindingOwnership(input.executionContext);
    const completed = completeRollbackRequest(rdcRequest, input.executionContext).request;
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
    const risk = rdcToolRisk(admitted.definition);
    const intervention = admitted.definition.evidence_kind === 'intervention';
    const routine = intervention || risk === 'low';
    const writes = admitted.definition.path_inputs.some(
      (entry) => entry.access === 'write' && admitted.args[entry.name] != null,
    );
    const mutates = admitted.definition.effects.some(
      (effect) => effect !== 'artifact_write' && effect !== 'replay_position_temporary',
    );
    const targets = ['event_id', 'stage', 'shader_id', 'replacement_id'].flatMap((key) =>
      admitted.args[key] === undefined ? [] : [`${key}=${String(admitted.args[key])}`],
    );
    const description = targets.length ? `${operation} (${targets.join(', ')}).` : `${operation}.`;
    const decision =
      protectedPaths.length || overwriteFiles.length
        ? {
            action: 'ask_user' as const,
            risk: 'high' as const,
            temporaryPathRoots: [],
            reason: [
              protectedPaths.length ? 'Access protected paths: ' + protectedPaths.join(', ') + '.' : '',
              overwriteFiles.length
                ? 'Replace existing files: ' + overwriteFiles.map((file) => file.path).join(', ') + '.'
                : '',
              description,
            ]
              .filter(Boolean)
              .join(' '),
          }
        : mode === 'full-access'
          ? { action: 'allow' as const, risk, reason: description, temporaryPathRoots: [] }
          : request(routine ? mode : 'default', description, risk, routine);
    return {
      ...decision,
      operation,
      permissionHint: writes || mutates ? 'mutation' : 'readonly',
      requiresHostChecks: intervention,
      ...(protectedPaths.length ? { rdcProtectedPaths: protectedPaths } : {}),
      ...(overwriteFiles.length ? { rdcOverwriteFiles: overwriteFiles } : {}),
      ...(decision.action === 'allow' && protectedPaths.length === 0 && overwriteFiles.length === 0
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
