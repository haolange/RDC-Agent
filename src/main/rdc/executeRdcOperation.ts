import { AppError } from '@shared/errors/appError';
import { samePath } from '../platform/paths';
import { grantDelegatedOutput } from '../sessions/artifacts/DelegatedArtifactAccess';
import { assertRdcBindingOwnership, authorizeRdcOperation } from './RdcOperationPolicy';
import { rdcDigest } from './RdcOperationCatalog';
import {
  assertMeasurementInputs,
  isUnchangedShaderResult,
  validateExecutionEvidence,
  verifyRollbackIdentity,
  type ActiveReplacement,
} from './RdcValidatedEvidence';
import { completeRollbackRequest } from './RdcRollbackResolution';
import { RdcOutputFiles } from './rdcOutputFiles';
import { RdcOperationInputSchema, type RdcOperationInput } from './RdcToolInput';
import { discoverRdcOperations, rdcCatalogView } from './RdcOperationDiscovery';
import { rdcExecutionIdentity, runRdcCall, type RdcCall, type RdcCallScope } from './RdcOperationCall';
import {
  outstandingInterventions,
  rdcExecutionReceipts,
  receiptsForReplay,
  replayStateAt,
  type RdcExecutionReceipt,
  type RdcReplayState,
} from './RdcExecutionReceipts';
import { rdcInvocationRecord } from './RdcInvocationRecord';
import { replayIncarnation } from './RdcTurnBindings';
import { parseRdcProcessIdentity } from './RdcProcessIdentity';
import type { AgentToolResult, ToolExecutionContext } from '../agent-runtime/agent/AgentTool';
import type { RdcOperationDefinition } from './RdcOperationCatalog';
import type { InvestigationContentRef } from '@shared/types/renderdocInvestigation';
import type { RdcNativeEnvelope } from './RdcNativeProtocol';
import type { RdcOperationFrame } from './RdcOperationWatcher';

type RdcExecutionInput = Extract<RdcOperationInput, { operation: string }>;
type RdcBindingIdentity = NonNullable<NonNullable<ToolExecutionContext['rdcBinding']>['identity']>;

/** One native operation: what was asked, on whose replay, and the authority it runs under. */
interface ExecutionCall {
  input: RdcExecutionInput;
  context: ToolExecutionContext;
  identity: RdcBindingIdentity;
  scope: RdcCallScope;
  turnId: string;
  incarnation: { sessionId: string; version: number };
  /** What the host did on the caller's behalf, reported in the result. */
  notes: string[];
}

type ExecutionResult = AgentToolResult<{
  operation: string;
  exitCode: number;
  receipt?: InvestigationContentRef;
  rdcExecutionIdentity?: ReturnType<typeof rdcExecutionIdentity>;
  invocation?: ReturnType<typeof rdcInvocationRecord> & { startedAt: number; completedAt: number };
  replayState?: RdcReplayState;
  executionEvidence?: Record<string, unknown>;
  notes?: string[];
}>;

function activeReplacementsForLease(
  identity: NonNullable<ToolExecutionContext['rdcBinding']>['identity'],
): ActiveReplacement[] {
  if (!identity) return [];
  return outstandingInterventions(receiptsForReplay(rdcExecutionReceipts, identity)).map((receipt) => ({
    replacementId: receipt.evidence.replacementId,
    contextId: receipt.contextId,
    experimentId: receipt.experimentId,
  }));
}

/**
 * Sign one experiment phase under the replay incarnation it acted on. A delegated child's receipt lives with the root
 * session's replay and is granted back to the child as its own output.
 */
function signExperimentPhase(
  phase: Omit<RdcExecutionReceipt, 'sessionId' | 'leaseVersion' | 'argsFingerprint' | 'resultHash' | 'exitCode'>,
  holderSessionId: string,
  incarnation: { sessionId: string; version: number },
  signal: AbortSignal | undefined,
): InvestigationContentRef {
  const ref = rdcExecutionReceipts.write(
    {
      ...phase,
      sessionId: incarnation.sessionId,
      leaseVersion: incarnation.version,
      argsFingerprint: rdcDigest(phase.args),
      resultHash: rdcDigest(phase.result),
      exitCode: 0,
    },
    signal,
  );
  if (incarnation.sessionId !== holderSessionId)
    grantDelegatedOutput(holderSessionId, ref.uri, ref.expectedHash.replace(/^sha256:/, ''));
  return ref;
}

function resolveAuthorizedOperation(
  input: { operation: string; args: Record<string, unknown> },
  context: ToolExecutionContext,
  lease: { contextId: string; version: number },
  replaySessionId: string,
  frozenCaptureId: string | undefined,
): { definition: RdcOperationDefinition; args: Record<string, unknown>; protectedPaths: readonly string[] } {
  const cached = context.rdcAuthorized;
  if (
    cached?.syncFastPath &&
    cached.contextId === lease.contextId &&
    cached.leaseVersion === lease.version &&
    cached.replaySessionId === replaySessionId &&
    cached.captureFileId === frozenCaptureId &&
    cached.operation === input.operation &&
    cached.argsFingerprint === rdcDigest(input.args)
  ) {
    return {
      definition: cached.definition,
      args: structuredClone(cached.args),
      protectedPaths: cached.protectedPaths,
    };
  }
  return authorizeRdcOperation(input.operation, input.args, context, replaySessionId, frozenCaptureId);
}

/** Authorize the operation for this turn, then the protected inputs and experiment it names. */
function authorizeExecutionCall(execution: ExecutionCall): {
  definition: RdcOperationDefinition;
  args: Record<string, unknown>;
} {
  const { input, context, identity, scope } = execution;
  const { definition, args, protectedPaths } = resolveAuthorizedOperation(
    input,
    context,
    scope.lease,
    scope.replaySessionId,
    scope.frozenCaptureId,
  );
  if (protectedPaths.some((target) => !context.rdcProtectedPaths?.some((allowed) => samePath(allowed, target))))
    throw new AppError(
      'RDC_EXECUTION_DENIED',
      'Protected RDC input requires specific authorization for the resolved path.',
    );
  if (input.experimentId && !definition.evidence_kind) {
    // An ordinary read signs no phase, so the experiment id would only mislabel it; it is dropped and reported.
    execution.input = { ...input, experimentId: undefined };
    execution.notes.push(
      `experimentId ${input.experimentId} was ignored: ${input.operation} has no measurement, intervention or rollback capability, so it ran as an ordinary call: this reading signs no receipt and does not count toward that experiment's receipts. Its result records when it ran and the shader replacements active then.`,
    );
    return { definition, args };
  }
  // Establish durable signing capability before a potentially mutating call.
  if (input.experimentId) {
    rdcExecutionReceipts.prepare();
    assertMeasurementInputs(definition, args);
  }
  if (input.experimentId && definition.evidence_kind === 'rollback') {
    verifyRollbackIdentity(
      definition,
      args,
      scope.lease.contextId,
      input.experimentId,
      activeReplacementsForLease(identity),
    );
  }
  return { definition, args };
}

/** Sign the experiment phase a published result supports; an unchanged shader result signs nothing. */
async function signExecutionEvidence(
  execution: ExecutionCall,
  admitted: { definition: RdcOperationDefinition; args: Record<string, unknown>; outputs: RdcOutputFiles },
  payload: RdcNativeEnvelope,
  startedAt: number,
): Promise<{
  receipt?: InvestigationContentRef;
  unchangedShader: boolean;
  executionInterval: { startedAt: number; completedAt: number };
}> {
  const { input, context, identity, scope } = execution;
  const { definition, args, outputs } = admitted;
  const unchangedShader = isUnchangedShaderResult(definition, payload.data);
  const needsActiveReplacements =
    Boolean(input.experimentId) &&
    !unchangedShader &&
    (definition.evidence_kind === 'rollback' || Boolean(payload.data.frame_timing));
  const evidence =
    input.experimentId && !unchangedShader
      ? await validateExecutionEvidence(
          definition,
          args,
          payload.data,
          { ...context, publishedImage: outputs.evidenceImage(args, payload.data) },
          scope.lease.contextId,
          input.experimentId,
          needsActiveReplacements ? activeReplacementsForLease(identity) : [],
        )
      : null;
  scope.signal?.throwIfAborted();
  const executionInterval = { startedAt, completedAt: Date.now() };
  const receipt =
    input.experimentId && evidence
      ? signExperimentPhase(
          {
            projectId: scope.projectId,
            turnId: execution.turnId,
            toolCallId: scope.toolCallId,
            experimentId: input.experimentId,
            contextId: scope.lease.contextId,
            replaySessionId: scope.replaySessionId,
            operation: input.operation,
            definitionsFingerprint: context.rdcBinding!.definitionsFingerprint,
            processIdentity: parseRdcProcessIdentity(
              (payload.meta as Record<string, unknown> | undefined)?.process_identity,
            ),
            evidence,
            args,
            result: payload.data,
            ...executionInterval,
          },
          scope.sessionId,
          execution.incarnation,
          scope.signal,
        )
      : undefined;
  return { receipt, unchangedShader, executionInterval };
}

const NATIVE_SHADER_NOOP = {
  status: 'not-executed',
  reason: 'native-shader-noop',
  receiptIssued: false,
  message: 'Native status=noop: no build or shader replacement was performed. No intervention receipt was issued.',
};

/** Run the admitted operation, publish its outputs, sign its evidence and record what it left on the replay. */
async function runExecutionCall(
  execution: ExecutionCall,
  call: RdcCall,
  onProgress: ((frame: RdcOperationFrame) => void) | undefined,
): Promise<ExecutionResult> {
  const { definition, args } = authorizeExecutionCall(execution);
  const { input, context, scope } = execution;
  const outputs = new RdcOutputFiles(definition, args, context, input.args);
  call.admit({ operation: input.operation, definition, args, outputs });
  const replayState = replayStateAt(rdcExecutionReceipts, execution.identity);
  const startedAt = Date.now();
  await call.readEntry();
  let payload = await call.native(onProgress);
  // Observe a completed export before publication can fail, while the native lease still owns its result.
  if (outputs.hasOutputs) await call.observe();
  call.settle();
  scope.signal?.throwIfAborted();
  payload = outputs.publish(payload);
  const signed = await signExecutionEvidence(execution, { definition, args, outputs }, payload, startedAt);
  if (!outputs.hasOutputs) await call.observe();
  const identity = rdcExecutionIdentity(scope);
  const invocation = { ...rdcInvocationRecord(input.operation, args), ...signed.executionInterval };
  const executionEvidence = signed.unchangedShader ? NATIVE_SHADER_NOOP : undefined;
  const receipt = signed.receipt;
  outputs.commit();
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          result: payload,
          ...(execution.notes.length ? { notes: execution.notes } : {}),
          receipt,
          executionEvidence,
          rdcExecutionIdentity: identity,
          invocation,
          replayState,
        }),
      },
    ],
    details: {
      operation: input.operation,
      exitCode: 0,
      receipt,
      rdcExecutionIdentity: identity,
      invocation,
      replayState,
      executionEvidence,
      ...(execution.notes.length ? { notes: execution.notes } : {}),
    },
  };
}

export async function executeRdcOperation(
  raw: RdcOperationInput,
  toolCallId: string,
  signal: AbortSignal | undefined,
  context?: ToolExecutionContext,
  onProgress?: (frame: RdcOperationFrame) => void,
): Promise<ExecutionResult> {
  const parsed = RdcOperationInputSchema.parse(raw);
  signal?.throwIfAborted();
  const lease = assertRdcBindingOwnership(context);
  const ownedContext = context!;
  const binding = ownedContext.rdcBinding!;
  if ('discovery' in parsed) return discoverRdcOperations(parsed.discovery, rdcCatalogView(binding));
  const completed = completeRollbackRequest(parsed, ownedContext);
  const input = completed.request;
  const identity = binding.identity!;
  const replaySessionId = lease.runtimeContext.replaySessionId!;
  const incarnation = replayIncarnation(lease);
  const frozenCaptureId = identity.runtimeContext?.captureFileId;
  if (
    frozenCaptureId !== lease.runtimeContext.captureFileId ||
    identity.runtimeContext?.replaySessionId !== replaySessionId
  ) {
    throw new AppError('RDC_EXECUTION_DENIED', 'capture/replay identity changed since prepareTurn.');
  }
  const scope: RdcCallScope = {
    sessionId: ownedContext.sessionId!,
    projectId: ownedContext.projectId!,
    observedSessionId: incarnation.sessionId,
    lease,
    replaySessionId,
    frozenCaptureId,
    cli: binding.cli,
    toolCallId,
    signal,
    readOnly: false,
  };
  const execution: ExecutionCall = {
    input,
    context: ownedContext,
    identity,
    scope,
    turnId: ownedContext.turnId!,
    incarnation,
    notes: completed.note ? [completed.note] : [],
  };
  return runRdcCall(scope, (call) => runExecutionCall(execution, call, onProgress));
}
