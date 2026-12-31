import { AppError } from '@shared/errors/appError';
import { samePath } from '../platform/paths';
import { grantDelegatedOutput } from '../sessions/artifacts/DelegatedArtifactAccess';
import { assertGpuBindingOwnership, authorizeGpuOperation } from './GpuOperationPolicy';
import { gpuDigest } from './GpuOperationCatalog';
import {
  assertMeasurementInputs,
  isUnchangedShaderResult,
  validateExecutionEvidence,
  verifyRollbackIdentity,
  type ActiveReplacement,
} from './GpuValidatedEvidence';
import { completeRollbackRequest } from './GpuRollbackResolution';
import { GpuOutputFiles } from './gpuOutputFiles';
import { GpuOperationInputSchema, type GpuOperationInput } from './GpuToolInput';
import { discoverGpuOperations, gpuCatalogView } from './GpuOperationDiscovery';
import { gpuExecutionIdentity, gpuProvenance, runGpuCall, type GpuCall, type GpuCallScope } from './GpuOperationCall';
import {
  outstandingInterventions,
  gpuExecutionReceipts,
  receiptsForReplay,
  replayStateAt,
  type GpuExecutionReceipt,
  type GpuReplayState,
} from './GpuExecutionReceipts';
import { gpuInvocationRecord } from './GpuInvocationRecord';
import { replayIncarnation } from './GpuTurnBindings';
import { parseGpuProcessIdentity } from './GpuProcessIdentity';
import type { AgentToolResult, ToolExecutionContext } from '../agent-runtime/agent/AgentTool';
import type { GpuOperationDefinition } from './GpuOperationCatalog';
import type { InvestigationContentRef } from '@shared/types/renderdocInvestigation';
import type { GpuNativeEnvelope } from './GpuNativeProtocol';
import type { GpuOperationFrame } from './GpuOperationWatcher';

type GpuExecutionInput = Extract<GpuOperationInput, { operation: string }>;
type GpuBindingIdentity = NonNullable<NonNullable<ToolExecutionContext['gpuBinding']>['identity']>;

/** One native operation: what was asked, on whose replay, and the authority it runs under. */
interface ExecutionCall {
  input: GpuExecutionInput;
  context: ToolExecutionContext;
  identity: GpuBindingIdentity;
  scope: GpuCallScope;
  turnId: string;
  incarnation: { sessionId: string; version: number };
  /** What the host did on the caller's behalf, reported in the result. */
  notes: string[];
}

type ExecutionResult = AgentToolResult<{
  operation: string;
  exitCode: number;
  receipt?: InvestigationContentRef;
  gpuExecutionIdentity?: ReturnType<typeof gpuExecutionIdentity>;
  invocation?: ReturnType<typeof gpuInvocationRecord> & { startedAt: number; completedAt: number };
  replayState?: GpuReplayState;
  executionEvidence?: Record<string, unknown>;
  notes?: string[];
}>;

function activeReplacementsForLease(
  identity: NonNullable<ToolExecutionContext['gpuBinding']>['identity'],
): ActiveReplacement[] {
  if (!identity) return [];
  return outstandingInterventions(receiptsForReplay(gpuExecutionReceipts, identity)).map((receipt) => ({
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
  phase: Omit<GpuExecutionReceipt, 'sessionId' | 'leaseVersion' | 'argsFingerprint' | 'resultHash' | 'exitCode'>,
  holderSessionId: string,
  incarnation: { sessionId: string; version: number },
  signal: AbortSignal | undefined,
): InvestigationContentRef {
  const ref = gpuExecutionReceipts.write(
    {
      ...phase,
      sessionId: incarnation.sessionId,
      leaseVersion: incarnation.version,
      argsFingerprint: gpuDigest(phase.args),
      resultHash: gpuDigest(phase.result),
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
): { definition: GpuOperationDefinition; args: Record<string, unknown>; protectedPaths: readonly string[] } {
  const cached = context.gpuAuthorized;
  if (
    cached?.syncFastPath &&
    cached.contextId === lease.contextId &&
    cached.leaseVersion === lease.version &&
    cached.replaySessionId === replaySessionId &&
    cached.captureFileId === frozenCaptureId &&
    cached.operation === input.operation &&
    cached.argsFingerprint === gpuDigest(input.args)
  ) {
    return {
      definition: cached.definition,
      args: structuredClone(cached.args),
      protectedPaths: cached.protectedPaths,
    };
  }
  return authorizeGpuOperation(input.operation, input.args, context, replaySessionId, frozenCaptureId);
}

/** Authorize the operation for this turn, then the protected inputs and experiment it names. */
function authorizeExecutionCall(execution: ExecutionCall): {
  definition: GpuOperationDefinition;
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
  if (protectedPaths.some((target) => !context.gpuProtectedPaths?.some((allowed) => samePath(allowed, target))))
    throw new AppError(
      'GPU_EXECUTION_DENIED',
      'Protected GPU input requires specific authorization for the resolved path.',
    );
  // Traces are observations of their own, not the replay measurement an experiment receipt states.
  const signs = definition.evidence_kind && definition.namespace !== 'trace';
  if (input.experimentId && !signs) {
    // An ordinary read signs no phase, so the experiment id would only mislabel it; it is dropped and reported.
    execution.input = { ...input, experimentId: undefined };
    execution.notes.push(
      `experimentId ${input.experimentId} was ignored: ${input.operation} has no measurement, intervention or rollback capability, so it ran as an ordinary call: this reading signs no receipt and does not count toward that experiment's receipts. Its result records when it ran and the shader replacements active then.`,
    );
    return { definition, args };
  }
  // Establish durable signing capability before a potentially mutating call.
  if (input.experimentId) {
    gpuExecutionReceipts.prepare();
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
  admitted: { definition: GpuOperationDefinition; args: Record<string, unknown>; outputs: GpuOutputFiles },
  payload: GpuNativeEnvelope,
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
    (definition.evidence_kind === 'rollback' || Boolean(payload.data.conditions));
  const evidence =
    input.experimentId && !unchangedShader
      ? await validateExecutionEvidence(
          definition,
          args,
          payload.data,
          {
            ...context,
            publishedImage: outputs.evidenceImage(args, payload.data),
            captureSha256: scope.lease.runtimeContext.captureSha256,
          },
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
            definitionsFingerprint: context.gpuBinding!.definitionsFingerprint,
            processIdentity: parseGpuProcessIdentity(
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
  call: GpuCall,
  onProgress: ((frame: GpuOperationFrame) => void) | undefined,
): Promise<ExecutionResult> {
  const { definition, args } = authorizeExecutionCall(execution);
  const { input, context, scope } = execution;
  const outputs = new GpuOutputFiles(definition, args, context, input.args);
  call.admit({ operation: input.operation, definition, args, outputs });
  const replayState = replayStateAt(gpuExecutionReceipts, execution.identity);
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
  const identity = gpuExecutionIdentity(scope);
  const invocation = { ...gpuInvocationRecord(input.operation, args), ...signed.executionInterval };
  const executionEvidence = signed.unchangedShader ? NATIVE_SHADER_NOOP : undefined;
  const receipt = signed.receipt;
  outputs.commit();
  return {
    structuredData: payload.data,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          result: payload,
          ...(execution.notes.length ? { notes: execution.notes } : {}),
          receipt,
          executionEvidence,
          gpuExecutionIdentity: identity,
          invocation,
          replayState,
        }),
      },
    ],
    details: {
      operation: input.operation,
      exitCode: 0,
      receipt,
      gpuExecutionIdentity: identity,
      gpuProvenance: gpuProvenance(scope),
      invocation,
      replayState,
      executionEvidence,
      ...(execution.notes.length ? { notes: execution.notes } : {}),
    },
  };
}

export async function executeGpuOperation(
  raw: GpuOperationInput,
  toolCallId: string,
  signal: AbortSignal | undefined,
  context?: ToolExecutionContext,
  onProgress?: (frame: GpuOperationFrame) => void,
): Promise<ExecutionResult> {
  const parsed = GpuOperationInputSchema.parse(raw);
  signal?.throwIfAborted();
  const lease = assertGpuBindingOwnership(context);
  const ownedContext = context!;
  const binding = ownedContext.gpuBinding!;
  if ('discovery' in parsed) return discoverGpuOperations(parsed.discovery, gpuCatalogView(binding));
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
    throw new AppError('GPU_EXECUTION_DENIED', 'capture/replay identity changed since prepareTurn.');
  }
  const scope: GpuCallScope = {
    sessionId: ownedContext.sessionId!,
    projectId: ownedContext.projectId!,
    observedSessionId: incarnation.sessionId,
    lease,
    replaySessionId,
    frozenCaptureId,
    definitionsFingerprint: binding.definitionsFingerprint,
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
  return runGpuCall(scope, (call) => runExecutionCall(execution, call, onProgress));
}
