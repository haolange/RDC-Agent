import { GENERAL_AGENT_ID } from '@shared/types/agent';
import { childScopePrefix, rootScopeId } from '@shared/utils/executionScope';
import { normalizeAskUserQuestions } from '@shared/utils/askUser';
import { AppError } from '@shared/errors/appError';
import { executeWithPermissionAdmission } from '../permissions/ToolPermissionAdmission';
import { withProcessExecutionOwner } from '../../runtime/ResourceExecutionLifetime';
import { getGpuTurnBinding } from '../../gpu-tool/GpuTurnBindings';
/**
 * ToolExecutorFactory — createToolExecutor and tool-call mediation helpers.
 * Per-tool behaviour (concurrency class, host prompts, capture access, Knowledge roots,
 * result presentation) is read from the declared `AgentTool.spec`, never from the tool name.
 */

import { getWorkspaceRoot, withTemporaryPathAccess } from '../../runtime/toolFiles';
import { buildDiagnosticAgentEvent } from '../AgentEventBridge';
import { agentUserInputRequestService } from '../interactions/AgentUserInputRequestService';
import { authorizeToolPermission, ToolPermissionDenied } from '../permissions/ToolPermissionAuthorization';
import { hookEngine } from '../../hooks/HookEngine';
import { appPathService } from '../../runtime/AppPathService';
import { policyLimitToolResult } from '../agent/ToolCallDispatch';
import { countSubagentDispatches, isConcurrencySafeSpec, resourceClaimOf } from '../agent/toolConcurrency';
import { sessionRecordStore } from '../../sessions/store/sessionStores';
import { delegatedArtifactOwner } from '../../sessions/artifacts/DelegatedArtifactAccess';
import { artifactizeToolResult } from '../tools/ToolResultArtifactizer';
import { GpuNativeFailure } from '../../gpu-tool/GpuNativeProtocol';
import { suspendGpuInteractionLock } from '../../gpu-tool/GpuOperationCoordinator';
import { getGpuContextLease } from '../../gpu-tool/GpuRuntimeContextRegistry';
import { runtimePermissionStateService } from '../../runtime/RuntimePermissionStateService';
import { toolFailure, toolFailureOf, toolResultMessage } from '../../runtime/toolFailure';
import { reserveDispatchBudget } from './TurnCoordinator';
import { normalizeToolName } from './RuntimeToolPolicy';
import { extractDeferredToolNamesFromToolSearchDetails, isMcpPrefixedToolName } from './deferredTools';
import { flushPolicyBudgetObservers } from './DelegationBudget';
import { executePlanArtifact, type PlanArtifactToolCall } from './PlanArtifactSubmission';
import { toolResourceArbiter, toolResourceKey } from './ToolResourceArbiter';
import { recoverQuarantinedCapture } from './RuntimeCaptureRecovery';
import { attachNestedExchanges, runNestedToolCall } from './NestedToolCalls';
import {
  admitToolCall,
  captureAccessDenial,
  reserveCallBudget,
  validateToolArguments,
  type DenyTool,
  type ToolCallAdmissionDeps,
  type ToolExecutorScope,
  type ValidatedToolCall,
} from './ToolCallAdmission';
import { ASK_USER_QUESTIONS_REQUIRED } from './WorkbenchTools';
import type { ApprovedCaptureController } from './ApprovedCaptureController';
import type { RuntimeToolResolver, ToolExecutorRuntimeContext } from './orchestratorTypes';
import type { DeferredToolActivationTracker } from './DeferredToolActivationTracker';
import type { ToolCallContent, ToolResultMessage } from '../core/types';
import type { ToolCall } from '@shared/types/tool';
import type { ToolExecutor } from '../agent/AgentLoop';
import type { AgentTool, AgentToolResult, ToolExecutionContext } from '../agent/AgentTool';
import type { HookEvent } from '@shared/types/gpuRuntime';
import type { AgentRole } from '@shared/types/agent';
import type { AgentPermissionDecision } from '../permissions/AgentPermissionPolicy';
import type { RuntimePermissionState } from '@shared/types/runtimePermission';

function ownedSessionDir(locate: () => string): string[] {
  try {
    return [locate()];
  } catch {
    return [];
  }
}

/**
 * The turn's own session folders that read-only file tools read without approval: its attachments and its artifacts.
 * A delegated child reads its owner's artifacts only through its frozen grant, so it gets the attachments alone.
 */
export function sessionReadRootsFor(sessionId: string | null): string[] {
  if (!sessionId) return [];
  return [
    ...ownedSessionDir(() => sessionRecordStore.getSessionAttachmentsDir(sessionId)),
    ...(delegatedArtifactOwner(sessionId) === null
      ? ownedSessionDir(() => sessionRecordStore.getSessionArtifactsDir(sessionId))
      : []),
  ];
}

/** What the caller of one call is told while it runs; `onRawResult` receives the result before presentation. */
interface ToolEffectObservers {
  onUpdate?: (partialResult: unknown) => void;
  onExecutionStart?: (permissionState?: RuntimePermissionState) => void;
  onRawResult?: (result: AgentToolResult) => void;
}

export interface ToolExecutorFactoryDeps extends ToolCallAdmissionDeps {
  deferredActivation: DeferredToolActivationTracker;
  tools: Pick<RuntimeToolResolver, 'resolveRuntimeTools'>;
}

export class ToolExecutorFactory {
  private readonly successfulFileReads = new Map<string, Set<string>>();

  releaseSession(sessionId: string): void {
    this.successfulFileReads.delete(sessionId);
    for (const key of this.successfulFileReads.keys()) {
      if (key.startsWith(childScopePrefix(sessionId))) this.successfulFileReads.delete(key);
    }
  }

  private sessionFileReads(sessionId: string | null | undefined): Set<string> {
    if (!sessionId) return new Set();
    let reads = this.successfulFileReads.get(sessionId);
    if (!reads) {
      reads = new Set();
      this.successfulFileReads.set(sessionId, reads);
    }
    return reads;
  }
  constructor(private readonly deps: ToolExecutorFactoryDeps) {}

  activateDeferredTools(toolNames: string[], sessionId?: string | null): void {
    const activation = this.deps.activeTurns.getActiveTurn(sessionId)?.deferredActivation ?? null;
    if (!activation || toolNames.length === 0) {
      return;
    }
    const slot = this.deps.slots.getSlot(activation.slotKey);
    if (!slot) {
      return;
    }
    const { changed, injected } = this.deps.deferredActivation.activate({
      slotKey: activation.slotKey,
      toolNames,
      allDefinitions: activation.allDefinitions,
      activatedSet: slot.activatedDeferredTools,
    });
    if (!changed) {
      return;
    }
    // COW revision bump — next LLM round reads new activeTools via LoopRuntimeState.
    slot.agent.activateDeferredTools(slot.activatedDeferredTools, injected);
  }

  createToolExecutor(
    agentId: AgentRole,
    toolAllowlist: string[],
    sessionId?: string | null,
    runtimeContext?: ToolExecutorRuntimeContext,
  ): ToolExecutor {
    const scope = this.createExecutorScope(agentId, toolAllowlist, sessionId, runtimeContext);
    const specOf = (toolName: string) => scope.tools.get(normalizeToolName(toolName))?.spec;
    return {
      shouldEndTurnAfterToolResult: (result) => {
        const turn = this.deps.activeTurns.getActiveTurn(sessionId);
        // The result names the tool exactly as called; only the canonical name resolves.
        // A closing review that cannot finish ends the turn at the declaration that reported it.
        if (turn?.closingReview?.terminalFailure?.toolCallId === result.toolCallId) return true;
        return (
          !result.isError &&
          scope.tools.get(result.toolName)?.spec.interaction === 'plan-review' &&
          turn?.approvedPlan?.toolCallId === result.toolCallId
        );
      },
      isConcurrencySafe: (toolCall: ToolCall) => isConcurrencySafeSpec(specOf(toolCall.name)),
      isReadOnlyCall: (toolCall: ToolCall) => specOf(toolCall.name)?.isReadOnly === true,
      reserveDispatchBudget: (toolCalls: ToolCall[]) => {
        const cost = {
          toolCalls: toolCalls.filter((call) => specOf(call.name)?.exemptFromToolCallBudget !== true).length,
          subagents: countSubagentDispatches(toolCalls.map((call) => specOf(call.name))),
        };
        const reserved = reserveDispatchBudget(runtimeContext?.policyBudget, cost);
        if (reserved.ok) {
          for (const call of toolCalls) {
            scope.reservedCallIds.add(call.id);
          }
        }
        return reserved;
      },
      execute: async (toolCall, signal, onUpdate, onExecutionStart) =>
        attachNestedExchanges(
          scope,
          toolCall.id,
          await this.executeToolCall(scope, toolCall, signal, onUpdate, onExecutionStart),
        ),
    };
  }

  /** Frozen constraints / skills / policy / toolAllowlist come from the plan; mode is main-owned live state. */
  private createExecutorScope(
    agentId: AgentRole,
    toolAllowlist: string[],
    sessionId: string | null | undefined,
    runtimeContext: ToolExecutorRuntimeContext | undefined,
  ): ToolExecutorScope {
    const plan = runtimeContext?.effectivePlan;
    const effectiveToolAllowlist = plan ? [...plan.toolAllowlist] : toolAllowlist;
    const tools =
      runtimeContext?.resolvedTools ??
      this.deps.tools.resolveRuntimeTools(
        agentId,
        // Match the prepared schemas, including the tool_search closure. Building
        // from the broader profile list advertises tools the frozen Skill forbids.
        [...(plan?.skillIntersection ?? effectiveToolAllowlist)],
        sessionId,
        this.deps.activeTurns.getActiveTurn(sessionId),
        runtimeContext?.projectId ?? plan?.projectId,
        runtimeContext?.projectRootPath ?? plan?.projectRootPath,
        runtimeContext?.mcpPoolKey ?? null,
        {
          excludeGpuLeaseTools: plan?.excludeGpuLeaseTools === true,
          excludeSubagent: plan?.excludeSubagent === true,
          accessCeiling: plan?.accessCeiling,
          gpuCapabilities: plan?.gpuCapabilities,
        },
      ).toolMap;
    // Skill allowed-tools 收窄集（DESIGN Skills 条款：只收窄、不扩展）。
    // 多 skill：allowedTools = ∩(skill_i) ∩ runtimeAllowlist（空声明不参与）。
    return {
      agentId,
      sessionId,
      runtimeContext,
      plan,
      effectiveToolAllowlist,
      tools,
      activeSkillAllowlist: plan?.skillIntersection ? new Set(plan.skillIntersection) : null,
      planActivatedDeferredTools: new Set(plan?.activatedDeferredTools ?? []),
      reservedCallIds: new Set<string>(),
      nestedExchanges: new Map(),
    };
  }

  private async executeToolCall(
    scope: ToolExecutorScope,
    toolCall: ToolCallContent,
    signal?: AbortSignal,
    onUpdate?: (partialResult: unknown) => void,
    onExecutionStart?: (permissionState?: RuntimePermissionState) => void,
    onRawResult?: (result: AgentToolResult) => void,
  ): Promise<ToolResultMessage> {
    const { agentId, runtimeContext, sessionId } = scope;
    // A refusal reaches the `permission.denied` hooks before the model reads it.
    const denyTool: DenyTool = async (code, reason, details) => {
      await this.triggerRuntimeHooks('permission.denied', agentId, runtimeContext, {
        toolName: toolCall.name,
        toolCallId: toolCall.id,
        reason,
      });
      return toolResultMessage(toolCall, toolFailure(code, reason, details));
    };
    const admitted = admitToolCall(this.deps, scope, toolCall, denyTool, (names) =>
      this.activateDeferredTools(names, runtimeContext?.sessionId),
    );
    if (!admitted.ok) return admitted.result;
    const tool = admitted.value;
    const reserved = reserveCallBudget(scope, toolCall, tool);
    if (!reserved.ok) return policyLimitToolResult(toolCall, reserved);
    await flushPolicyBudgetObservers(runtimeContext?.policyBudget);
    const validated = validateToolArguments(tool, toolCall);
    if (!validated.ok) return validated.result;
    const call: ValidatedToolCall = { toolCall, tool, args: validated.value };
    const activeTurn = this.deps.activeTurns.getActiveTurn(runtimeContext?.sessionId ?? sessionId);
    if (
      tool.spec.capture &&
      scope.plan?.gpuCapabilities &&
      (activeTurn?.turnId !== runtimeContext?.turnId ||
        activeTurn?.runtimePlan?.gpuCapabilities !== scope.plan.gpuCapabilities)
    ) {
      return denyTool('PERMISSION_ADMISSION_STALE', 'The turn owning this GPU tool has ended.');
    }
    const captureDenial = await captureAccessDenial(call, activeTurn);
    if (captureDenial) return denyTool(captureDenial.code, captureDenial.reason);
    if (tool.spec.interaction === 'user-input') {
      return this.executeAskUserTool(
        { ...toolCall, arguments: call.args },
        agentId,
        runtimeContext,
        signal,
        onExecutionStart,
      );
    }
    if (tool.spec.interaction === 'plan-review') {
      return this.executePlanArtifactTool({
        toolCall: { ...toolCall, arguments: call.args },
        agentId,
        runtimeContext,
        signal,
        onExecutionStart,
      });
    }
    const control = activeTurn?.captureControl;
    const replayHealthy = control?.quarantined() === false;
    const observers = { onUpdate, onExecutionStart, onRawResult };
    const message = await this.executeToolEffect(scope, call, denyTool, signal, observers);
    return control && replayHealthy && control.quarantined()
      ? this.withRuntimeRecovery(scope, message, control, signal)
      : message;
  }

  /** The host recovers the replay this call left quarantined; the outcome rides on the call's own result. */
  private async withRuntimeRecovery(
    scope: ToolExecutorScope,
    message: ToolResultMessage,
    control: ApprovedCaptureController,
    signal?: AbortSignal,
  ): Promise<ToolResultMessage> {
    const sessionId = scope.runtimeContext?.sessionId ?? scope.sessionId;
    const projectRootPath = scope.runtimeContext?.projectRootPath ?? scope.plan?.projectRootPath ?? null;
    const resourceKey = toolResourceKey(projectRootPath, rootScopeId(sessionId ?? 'ephemeral'));
    const runtimeRecovery = await recoverQuarantinedCapture({
      control,
      permissionRevision: runtimePermissionStateService.getSnapshot().revision,
      runExclusive: (operation) => toolResourceArbiter.runExclusive(resourceKey, signal, operation),
      signal,
    });
    const content: ToolResultMessage['content'] = [
      ...message.content,
      { type: 'text', text: JSON.stringify({ runtimeRecovery }) },
    ];
    return message.isError
      ? { ...message, content, details: { ...message.details, runtimeRecovery } }
      : {
          ...message,
          content,
          details: { ...(message.details as Record<string, unknown> | undefined), runtimeRecovery },
        };
  }

  private buildExecutionContext(
    scope: ToolExecutorScope,
    tool: AgentTool,
    executorSessionId: string | null,
  ): ToolExecutionContext {
    const { plan, runtimeContext, sessionId } = scope;
    const projectRootPath = runtimeContext?.projectRootPath ?? plan?.projectRootPath ?? null;
    const turn = this.deps.activeTurns.getActiveTurn(executorSessionId);
    const executionPlan = turn?.runtimePlan ?? plan;
    return {
      successfulFileReads: this.sessionFileReads(runtimeContext?.sessionId ?? sessionId),
      ...(!tool.spec.shellCommand && executionPlan
        ? { gpuBinding: getGpuTurnBinding(executionPlan), captureControl: turn?.captureControl ?? undefined }
        : {}),
      agentId: scope.agentId,
      accessCeiling: plan?.accessCeiling,
      turnId: runtimeContext?.turnId,
      excludeGpuLeaseTools: plan?.excludeGpuLeaseTools,
      workspaceRoot: projectRootPath ?? getWorkspaceRoot(),
      projectRootPath,
      projectId: runtimeContext?.projectId ?? plan?.projectId ?? null,
      sessionId: runtimeContext?.sessionId ?? null,
      visionInputMode: plan?.routeCapability.visionInputMode ?? 'disabled',
      nestedToolCall: (request, signal) =>
        runNestedToolCall({
          scope,
          request,
          signal,
          activeTurns: this.deps.activeTurns,
          execute: (...args) => this.executeToolCall(scope, ...args),
        }),
      ...(tool.spec.knowledgeRoots === 'reference' ? { knowledgeReadRoots: plan?.knowledgeReadRoots ?? [] } : {}),
    };
  }

  private async runBeforeCallHooks(
    scope: ToolExecutorScope,
    toolCall: ToolCallContent,
    validatedArgs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    const beforeHooks = await this.triggerRuntimeHooks(
      'tool.before-call',
      scope.agentId,
      scope.runtimeContext,
      {
        toolName: toolCall.name,
        toolCallId: toolCall.id,
        arguments: structuredClone(validatedArgs),
      },
      signal,
    );
    if (!beforeHooks.allowed) {
      throw new ToolPermissionDenied(
        'HOOK_DENIED',
        `A blocking lifecycle hook denied this tool call: ${beforeHooks.reason ?? 'reason unavailable'}`,
      );
    }
  }

  private resolveExecutionResourceKey(scope: ToolExecutorScope, toolCallName: string): string {
    const projectRootPath = scope.runtimeContext?.projectRootPath ?? scope.plan?.projectRootPath ?? null;
    const ownerSessionId = rootScopeId(scope.runtimeContext?.sessionId ?? scope.sessionId ?? 'ephemeral');
    return isMcpPrefixedToolName(toolCallName) && scope.runtimeContext?.mcpPoolKey
      ? `mcp::${scope.runtimeContext.mcpPoolKey}`
      : toolResourceKey(projectRootPath, ownerSessionId);
  }

  /** Recheck the captured turn, binding and arguments after approval or a resource wait. */
  private admissionGuard(
    scope: ToolExecutorScope,
    call: ValidatedToolCall,
    executorSessionId: string | null,
    toolContext: ToolExecutionContext,
  ) {
    const admissionTurn = this.deps.activeTurns.getActiveTurn(executorSessionId);
    const admissionGeneration = admissionTurn?.generation;
    const argumentIdentity = JSON.stringify(call.args);
    return () => {
      if (
        JSON.stringify(call.args) !== argumentIdentity ||
        (call.tool.spec.capture &&
          scope.plan?.gpuCapabilities &&
          (!admissionTurn?.runtimePlan ||
            admissionTurn.runtimePlan.gpuCapabilities !== scope.plan.gpuCapabilities ||
            getGpuTurnBinding(admissionTurn.runtimePlan) !== toolContext.gpuBinding)) ||
        (admissionTurn && !admissionTurn.isLive(admissionGeneration!))
      ) {
        throw new AppError('PERMISSION_ADMISSION_STALE', 'call arguments or turn changed.');
      }
    };
  }

  private async executeToolEffect(
    scope: ToolExecutorScope,
    call: ValidatedToolCall,
    denyTool: DenyTool,
    signal: AbortSignal | undefined,
    observers: ToolEffectObservers,
  ): Promise<ToolResultMessage> {
    const { onUpdate, onExecutionStart, onRawResult } = observers;
    const { agentId, plan, runtimeContext, sessionId, tools, activeSkillAllowlist } = scope;
    const { toolCall, tool, args: validatedArgs } = call;
    const validatedToolCall: ToolCallContent = { ...toolCall, arguments: validatedArgs };
    const executorSessionId = runtimeContext?.sessionId ?? sessionId ?? null;
    const knowledgeReadRoots = plan?.knowledgeReadRoots ?? [];
    const projectRootPath = runtimeContext?.projectRootPath ?? plan?.projectRootPath ?? null;
    const toolContext = this.buildExecutionContext(scope, tool, executorSessionId);
    const policyBudget = runtimeContext?.policyBudget;
    const permissionConstraints = plan?.permissionConstraints;
    if (signal?.aborted) return denyTool('TOOL_CANCELLED', 'Tool call cancelled before execution.');
    if (policyBudget) {
      const current = reserveDispatchBudget(policyBudget, { toolCalls: 0, subagents: 0 });
      if (!current.ok) return policyLimitToolResult(toolCall, current);
    }
    try {
      let executionAnnounced = false;
      const announceExecution = (state: RuntimePermissionState) => {
        if (!executionAnnounced) {
          executionAnnounced = true;
          onExecutionStart?.(state);
        }
      };
      if (!permissionConstraints)
        throw new ToolPermissionDenied('PERMISSION_CONSTRAINTS_MISSING', 'a prepared runtime plan is required.');
      const injectKnowledgeRoots = tool.spec.knowledgeRoots === 'read-access';
      const executeEffect = (permissionDecision: AgentPermissionDecision, permissionState: RuntimePermissionState) =>
        withProcessExecutionOwner(runtimeContext?.sessionId ?? sessionId, () =>
          withTemporaryPathAccess(
            {
              ...toolContext,
              gpuOverwriteFiles: permissionDecision.gpuOverwriteFiles,
              gpuProtectedPaths: permissionDecision.gpuProtectedPaths,
              gpuAuthorized: permissionDecision.gpuAuthorized,
            },
            [...permissionDecision.temporaryPathRoots, ...(injectKnowledgeRoots ? knowledgeReadRoots : [])],
            (scopedContext) => {
              permissionDecision.recheckHostFacts?.();
              announceExecution(permissionState);
              return tool.execute(toolCall.id, validatedArgs, signal, onUpdate, scopedContext);
            },
          ),
        );
      // Unsafe effects from parent and detached children share the same
      // session/project/pool gate. Orchestration calls take no claim; locking a
      // dispatcher here would deadlock while awaiting child effects.
      const resourceKey = this.resolveExecutionResourceKey(scope, toolCall.name);
      const assertLive = this.admissionGuard(scope, call, executorSessionId, toolContext);
      const result = await executeWithPermissionAdmission({
        signal,
        beforeExecute: () => this.runBeforeCallHooks(scope, toolCall, validatedArgs, signal),
        assertLive,
        authorize: (snapshot, approvalSignal) =>
          authorizeToolPermission(
            {
              decision: {
                executionContext: toolContext,
                accessCeiling: plan.accessCeiling,
                effectiveToolNames: [...tools.keys()].filter(
                  (name) => !activeSkillAllowlist || activeSkillAllowlist.has(name),
                ),
                tool,
                toolCall: validatedToolCall,
                projectRootPath,
                permissionConstraints,
                compiledPolicy: plan.policy,
                sessionReadRoots: sessionReadRootsFor(executorSessionId),
                knowledgeReadRoots,
              },
              approval:
                runtimeContext?.eventContext && runtimeContext.turnId
                  ? {
                      agentId,
                      sessionId: runtimeContext.sessionId ?? null,
                      turnId: runtimeContext.turnId,
                      toolCallId: toolCall.id,
                      toolName: toolCall.name,
                      context: runtimeContext.eventContext,
                      onEvent: runtimeContext.onEvent,
                    }
                  : undefined,
              review: runtimeContext,
              assertLive,
            },
            snapshot,
            approvalSignal,
          ),
        withResource: async (operation, permissionState) => {
          // The affected child may itself be waiting for this resource. Join it
          // after authorization but before taking the recovery's exclusive lock.
          if (
            tool.spec.capture?.recovers?.(validatedArgs) &&
            toolContext.captureControl &&
            toolContext.agentId === GENERAL_AGENT_ID &&
            toolContext.accessCeiling === 'full' &&
            toolContext.turnId &&
            toolContext.sessionId &&
            toolContext.projectId
          ) {
            announceExecution(permissionState);
            await toolContext.captureControl.prepareRecovery(permissionState.revision, signal);
          }
          const claim = resourceClaimOf(tool.spec);
          return claim === 'none'
            ? operation()
            : claim === 'shared'
              ? toolResourceArbiter.runShared(resourceKey, signal, operation)
              : toolResourceArbiter.runExclusive(resourceKey, signal, operation);
        },
        execute: executeEffect,
      });
      onRawResult?.(result);
      await this.triggerRuntimeHooks('tool.after-call', agentId, runtimeContext, {
        toolName: toolCall.name,
        toolCallId: toolCall.id,
        isError: result.isError === true,
      });
      // Deferred 激活：仅声明 activatesDeferredTools 的发现工具可激活；直接调用未激活 deferred → 上文已 fail-closed。
      if (tool.spec.activatesDeferredTools === true && result.isError !== true) {
        this.activateDeferredTools(
          extractDeferredToolNamesFromToolSearchDetails(result.details),
          runtimeContext?.sessionId,
        );
      }
      // skill_read is discovery only. Armed-skill ∩ is frozen on prepareTurn
      // from profile.skills / composer $skill / /skills — not from a read.
      return toolResultMessage(toolCall, this.presentToolResult(scope, call, result));
    } catch (error) {
      if (error instanceof ToolPermissionDenied)
        return error.code === 'APPROVAL_REQUIRED'
          ? this.createApprovalRequiredToolResult(toolCall, agentId, error.message)
          : denyTool(error.code, error.message, error.details);
      await this.triggerRuntimeHooks('tool.on-error', agentId, runtimeContext, {
        toolName: toolCall.name,
        toolCallId: toolCall.id,
        error: error instanceof Error ? error.message : String(error),
      });
      if (tool.spec.presentation?.deliversNativeFailure && error instanceof GpuNativeFailure && error.deliveryResult) {
        onRawResult?.(error.deliveryResult);
        return this.deliverNativeFailure(scope, toolCall, error.deliveryResult);
      }
      return toolResultMessage(toolCall, toolFailureOf(error));
    }
  }

  /** A native failure reaches the model as pinned evidence, kept even below the offload threshold. */
  private deliverNativeFailure(
    scope: ToolExecutorScope,
    toolCall: ToolCallContent,
    delivered: AgentToolResult,
  ): ToolResultMessage {
    return toolResultMessage(
      toolCall,
      artifactizeToolResult({
        sessionId: scope.runtimeContext?.sessionId ?? scope.sessionId,
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        result: delivered,
        pinBelowThreshold: true,
      }),
    );
  }

  /** Error results stay inline unless the tool keeps them; the rest go through the session artifact path. */
  private presentToolResult(
    scope: ToolExecutorScope,
    call: ValidatedToolCall,
    result: AgentToolResult,
  ): AgentToolResult {
    const presentation = call.tool.spec.presentation;
    if (result.isError === true && !presentation?.keepErrorResults) return result;
    const sessionId = scope.runtimeContext?.sessionId ?? scope.sessionId;
    // Every stored image is listed by the receipt of the call that returned it, so citing that receipt is enough to
    // hand a reviewer the pixels.
    const returnsImage = Boolean(sessionId) && result.content.some((block) => block.type === 'image' && block.data);
    return artifactizeToolResult({
      sessionId,
      toolCallId: call.toolCall.id,
      toolName: call.toolCall.name,
      result,
      pinBelowThreshold: returnsImage || presentation?.pinEvidence?.(call.args, result) === true,
    });
  }

  async triggerRuntimeHooks(
    event: HookEvent,
    agentId: AgentRole,
    runtimeContext: ToolExecutorRuntimeContext | undefined,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ allowed: boolean; reason?: string }> {
    const projectRoot = runtimeContext?.projectRootPath ?? undefined;
    const toolName = typeof payload.toolName === 'string' ? payload.toolName : undefined;
    hookEngine.load(appPathService.getUserResourcePaths().hooksPath, projectRoot ?? undefined);
    if (!hookEngine.hasMatchingHooks(event, agentId, toolName)) return { allowed: true };
    const results = await toolResourceArbiter
      .runExclusive(toolResourceKey(projectRoot, runtimeContext?.sessionId ?? 'ephemeral'), signal, () =>
        withProcessExecutionOwner(runtimeContext?.sessionId, () =>
          hookEngine.trigger(event, {
            event,
            agentId,
            toolName,
            sessionId: runtimeContext?.sessionId ?? undefined,
            projectRoot: projectRoot ?? undefined,
            payload,
          }),
        ),
      )
      .catch(() => null);
    // A quarantined or aborted process prevents further hook effects; the original tool
    // result must still reach the caller without waiting for an unknown exit.
    if (!results) {
      return {
        allowed: false,
        reason: signal?.aborted
          ? 'Tool call cancelled while waiting for hook.'
          : 'Hook process state could not be confirmed',
      };
    }
    for (const result of results) {
      if (!runtimeContext?.eventContext || !runtimeContext.onEvent) continue;
      runtimeContext.onEvent(
        buildDiagnosticAgentEvent(runtimeContext.eventContext, {
          code: `hook.${result.status}`,
          severity: result.status === 'completed' ? 'info' : result.allowed ? 'warning' : 'error',
          message: `Hook ${result.hookId}: ${result.status}${!result.allowed && result.reason ? ` · ${result.reason}` : ''}`,
          toolCallId: typeof payload.toolCallId === 'string' ? payload.toolCallId : undefined,
          technicalMessage: JSON.stringify({
            exitCode: result.exitCode,
            reason: result.reason,
            stdout: result.stdout,
            stderr: result.stderr,
          }),
        }),
      );
    }
    const blockingResult = results.find((result) => !result.allowed);
    return blockingResult
      ? { allowed: false, reason: blockingResult.reason ?? `Hook ${blockingResult.hookId} failed` }
      : { allowed: true };
  }

  /** Runs a plan_artifact call against this factory's active turns. */
  executePlanArtifactTool(call: PlanArtifactToolCall): Promise<ToolResultMessage> {
    return executePlanArtifact({ ...call, activeTurns: this.deps.activeTurns });
  }

  async executeAskUserTool(
    toolCall: ToolCallContent,
    agentId: AgentRole,
    runtimeContext: ToolExecutorRuntimeContext | undefined,
    signal?: AbortSignal,
    onExecutionStart?: () => void,
  ): Promise<ToolResultMessage> {
    const questions = normalizeAskUserQuestions(toolCall.arguments);
    if (questions.length === 0)
      return toolResultMessage(toolCall, toolFailure('TOOL_ARGUMENTS_INVALID', ASK_USER_QUESTIONS_REQUIRED));
    if (!runtimeContext?.eventContext || !runtimeContext.turnId)
      return toolResultMessage(
        toolCall,
        toolFailure('TOOL_CONTEXT_MISSING', 'ask_user requires an active conversation interaction bridge.'),
      );
    try {
      onExecutionStart?.();
      // Only a session with no open capture hands the Capture panel to the user, so they can open one; an open
      // replay stays locked because the turn's frozen binding and signed entry position depend on it.
      const resumeReplayLock =
        runtimeContext.sessionId && !getGpuContextLease(runtimeContext.sessionId)
          ? suspendGpuInteractionLock(runtimeContext.sessionId, runtimeContext.turnId)
          : () => undefined;
      const answer = await agentUserInputRequestService
        .request({
          agentId,
          sessionId: runtimeContext.sessionId ?? null,
          turnId: runtimeContext.turnId,
          toolCallId: toolCall.id,
          questions,
          context: runtimeContext.eventContext,
          onEvent: runtimeContext.onEvent,
          signal,
        })
        .finally(() => {
          // A cancelled turn releases its hold when it clears; only a turn that continues takes the replay back.
          if (!signal?.aborted) resumeReplayLock();
        });

      return toolResultMessage(toolCall, { content: [{ type: 'text', text: answer }] });
    } catch (error) {
      return toolResultMessage(toolCall, toolFailureOf(error));
    }
  }

  createApprovalRequiredToolResult(toolCall: ToolCallContent, agentId: AgentRole, reason: string): ToolResultMessage {
    return toolResultMessage(
      toolCall,
      toolFailure(
        'APPROVAL_REQUIRED',
        `Approval required for tool "${toolCall.name}" before it can run for ${agentId}. ${reason} No changes were made.`,
      ),
    );
  }
}
