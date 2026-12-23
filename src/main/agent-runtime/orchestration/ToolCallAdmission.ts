/**
 * ToolCallAdmission — the gates a model tool call passes before permission review:
 * runtime allowlist, frozen Skill intersection, policy, deferred activation, budget,
 * argument validation and live-capture access. Behaviour comes from the declared
 * `AgentTool.spec`, never from the tool name.
 */

import { toolToDefinition } from '../agent/AgentTool';
import { isToolDeniedByPolicy } from '../permissions/PolicyCompiler';
import { ToolValidationError, toolValidator } from '../core/ToolValidator';
import { toolErrorCode, toolFailure, toolResultMessage } from '../../runtime/toolFailure';
import { reserveDispatchBudget, type TurnHandle } from './TurnCoordinator';
import { isSkillNarrowingExempt, normalizeToolName } from './RuntimeToolPolicy';
import { isMcpPrefixedToolName } from './deferredTools';
import type { ActiveTurnLookup, ToolExecutorRuntimeContext } from './orchestratorTypes';
import type { AgentSlotRegistry } from './AgentSlotRegistry';
import type { EffectiveRuntimePlan } from '../EffectiveRuntimePlan';
import type { AgentTool } from '../agent/AgentTool';
import type { ConcurrentDispatchReserveResult } from '../agent/ConcurrentToolScheduler';
import type { ToolCallContent, ToolResultMessage } from '../core/types';
import type { ToolCall } from '@shared/types/tool';
import type { ErrorCode } from '@shared/errors/errorCodes';
import type { AgentRole } from '@shared/types/agent';

/** The runtime allowlist checks a call passes before permission review (RuntimeToolAssembly). */
export interface RuntimeToolPolicyCheck {
  isAllowedForRuntime(
    agentId: AgentRole,
    toolName: string,
    frozenToolAllowlist?: readonly string[],
    excludeRdcLeaseTools?: boolean,
  ): boolean;
  matchesToolAllowlist(toolName: string, toolAllowlist: string[]): boolean;
}

export interface ToolCallAdmissionDeps {
  slots: AgentSlotRegistry;
  activeTurns: ActiveTurnLookup;
  toolPolicy: RuntimeToolPolicyCheck;
}

/** Facts one executor freezes when it is created and applies to every call it mediates. */
export interface ToolExecutorScope {
  agentId: AgentRole;
  sessionId: string | null | undefined;
  runtimeContext: ToolExecutorRuntimeContext | undefined;
  plan: EffectiveRuntimePlan | undefined;
  effectiveToolAllowlist: string[];
  tools: Map<string, AgentTool>;
  /** Frozen on prepareTurn; skill_read does not re-narrow mid-turn. */
  activeSkillAllowlist: Set<string> | null;
  planActivatedDeferredTools: Set<string>;
  /** Calls whose dispatch budget was reserved with their group. */
  reservedCallIds: Set<string>;
}

/** One call that passed admission and argument validation. */
export interface ValidatedToolCall {
  toolCall: ToolCallContent;
  tool: AgentTool;
  args: Record<string, unknown>;
}

export type DenyTool = (code: ErrorCode, reason: string, details?: object) => Promise<ToolResultMessage>;
export type AdmissionGate<T> =
  { ok: true; value: T } | { ok: false; result: ToolResultMessage | Promise<ToolResultMessage> };

/** Why a call was refused before it ran: the code that names it and the sentence the model reads. */
export interface CallDenial {
  code: ErrorCode;
  reason: string;
}

/**
 * Runtime allowlist, frozen Skill intersection and policy, in that order. An MCP tool the Agent may use but has not
 * activated is activated by the call itself, as tool_search would have, and the call proceeds.
 */
export function admitToolCall(
  deps: ToolCallAdmissionDeps,
  scope: ToolExecutorScope,
  toolCall: ToolCall,
  denyTool: DenyTool,
  activateDeferred: (toolNames: string[]) => void,
): AdmissionGate<AgentTool> {
  const { agentId, plan, runtimeContext } = scope;
  const normalizedName = normalizeToolName(toolCall.name);
  const notAllowed = () => denyTool('TOOL_NOT_ALLOWED', `Policy denied tool "${toolCall.name}" for ${agentId}.`);
  if (
    !deps.toolPolicy.isAllowedForRuntime(
      agentId,
      toolCall.name,
      scope.effectiveToolAllowlist,
      plan?.excludeRdcLeaseTools === true,
    ) ||
    !scope.tools.has(normalizedName)
  ) {
    return { ok: false, result: notAllowed() };
  }
  if (
    scope.activeSkillAllowlist !== null &&
    !isSkillNarrowingExempt(normalizedName) &&
    !deps.toolPolicy.matchesToolAllowlist(normalizedName, Array.from(scope.activeSkillAllowlist))
  ) {
    return {
      ok: false,
      result: denyTool(
        'SKILL_TOOL_DENIED',
        `Tool "${toolCall.name}" is outside the allowed-tools set declared by the active skill.`,
      ),
    };
  }
  if (plan?.policy && isToolDeniedByPolicy(plan.policy, normalizedName)) {
    return {
      ok: false,
      result: denyTool('POLICY_DENIED', `POLICY_DENIED: tool "${toolCall.name}" is in deniedTools.`),
    };
  }
  if (isMcpPrefixedToolName(normalizedName)) {
    const activation = deps.activeTurns.getActiveTurn(runtimeContext?.sessionId)?.deferredActivation ?? null;
    const slot = activation ? deps.slots.getSlot(activation.slotKey) : undefined;
    const activatedByFrozenPlan = scope.planActivatedDeferredTools.has(normalizedName);
    const activatedDuringTurn = slot?.activatedDeferredTools.has(normalizedName) === true;
    if (!activatedByFrozenPlan && !activatedDuringTurn) activateDeferred([normalizedName]);
  }
  const tool = scope.tools.get(normalizedName);
  if (!tool) {
    return { ok: false, result: notAllowed() };
  }
  return { ok: true, value: tool };
}

/** A call not reserved with its group reserves itself. */
export function reserveCallBudget(
  scope: ToolExecutorScope,
  toolCall: ToolCall,
  tool?: AgentTool,
): ConcurrentDispatchReserveResult {
  const policyBudget = scope.runtimeContext?.policyBudget;
  const alreadyReserved = scope.reservedCallIds.delete(toolCall.id);
  if (policyBudget && !alreadyReserved) {
    return reserveDispatchBudget(policyBudget, {
      toolCalls: tool?.spec.exemptFromToolCallBudget ? 0 : 1,
      subagents: 0,
    });
  }
  return { ok: true };
}

export function validateToolArguments(
  tool: AgentTool,
  toolCall: ToolCallContent,
): AdmissionGate<Record<string, unknown>> {
  if (toolCall.invalidArguments !== undefined) {
    return {
      ok: false,
      result: toolResultMessage(
        toolCall,
        toolFailure(
          'TOOL_ARGUMENTS_INVALID',
          `TOOL_ARGUMENTS_INVALID: the arguments were not a JSON object. Received: ${toolCall.invalidArguments.slice(0, 200)}`,
        ),
      ),
    };
  }
  try {
    const definition = toolToDefinition(tool);
    const validatedArgs = toolValidator.validate(
      tool.argumentSchema ? { ...definition, parameters: tool.argumentSchema } : definition,
      toolCall.arguments,
    );
    tool.validateArgs?.(validatedArgs);
    return { ok: true, value: validatedArgs };
  } catch (error) {
    // A ToolValidationError already reads `TOOL_SCHEMA_VIOLATION: [tool] path: message`.
    const message =
      error instanceof ToolValidationError
        ? error.message
        : `TOOL_SCHEMA_VIOLATION: ${error instanceof Error ? error.message : String(error)}`;
    // An MCP tool may be called before its definition was ever shown; the refusal carries it.
    const schema = isMcpPrefixedToolName(normalizeToolName(tool.name))
      ? `\nParameters of ${tool.name}: ${JSON.stringify(tool.argumentSchema ?? toolToDefinition(tool).parameters).slice(0, 6_000)}`
      : '';
    return {
      ok: false,
      result: toolResultMessage(toolCall, toolFailure('TOOL_SCHEMA_VIOLATION', message + schema)),
    };
  }
}

/** A turn managing capture selection and restoration checks its controller before any live access. */
export const ORCHESTRATOR_REPLAY_DENIAL =
  'During approved Mission execution General orchestrates only. Keep capture_select / capture_restore / capture_recover; run every replay query or operation through subagent with profile executor (mode wait) and domainExtensions.rdc.requiresLease: true.';

/**
 * General's approved Mission execution is frozen as orchestrator-only: a call that queries or drives the replay, or
 * runs a native RDC operation, is denied so that an executor child does it under a delegated lease. Replay lifecycle
 * steps and calls that never touch the capture pass.
 */
export function orchestratorReplayDenial(
  call: ValidatedToolCall,
  plan: EffectiveRuntimePlan | null | undefined,
): CallDenial | null {
  const capture = call.tool.spec.capture;
  if (!plan?.orchestratorOnly || !capture) return null;
  const nativeOperation = capture.nativeOperation?.(call.args) === true;
  const replayQuery = capture.live(call.args) && !capture.replayLifecycle?.(call.args);
  return nativeOperation || replayQuery
    ? { code: 'ORCHESTRATOR_REPLAY_DENIED', reason: ORCHESTRATOR_REPLAY_DENIAL }
    : null;
}

export async function captureAccessDenial(
  call: ValidatedToolCall,
  activeTurn: TurnHandle | null,
): Promise<CallDenial | null> {
  const capture = call.tool.spec.capture;
  if (!activeTurn || !capture?.live(call.args)) return null;
  try {
    await activeTurn.prepareCaptureControl?.();
    activeTurn.captureControl?.assertLiveAccess(capture.recovers?.(call.args) === true);
  } catch (error) {
    return { code: toolErrorCode(error), reason: error instanceof Error ? error.message : String(error) };
  }
  return null;
}
