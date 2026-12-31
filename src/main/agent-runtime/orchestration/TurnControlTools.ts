/**
 * TurnControlTools — tools that read or declare the state of the running turn: turn_complete
 * records the structured completion declaration; runtime_context reports the execution's
 * identity, live permission mode, context usage and owning capture context.
 */

import { AppError } from '@shared/errors/appError';
import { UNRESOLVED_BLOCKERS } from '@shared/types/unresolvedWork';
import { isEphemeralScopeId, isSubagentScopeId, isTransientScopeId } from '@shared/utils/executionScope';
import { runtimePermissionStateService } from '../../runtime/RuntimePermissionStateService';
import { assertGpuContextLeaseOwnership, getGpuContextLease } from '../../gpu-tool/GpuRuntimeContextRegistry';
import { gpuSessionService } from '../../gpu-tool/GpuSessionService';
import { projectWorkspaceStore, sessionRecordStore } from '../../sessions/store/sessionStores';
import { readGpuHostControls } from '../../gpu-tool/GpuHostControls';
import { debuggerLlmService } from '../context/DebuggerLlmService';
import { TURN_COMPLETION_SHAPE, TURN_RESULT_FIELDS } from './turnCompletionContract';
import { CompletionChecklistError, collectCompletionGaps } from './TurnCompletionChecklist';
import { assertWaivableChecks } from './userOverridePolicy';
import type { ClosingReviewGate } from './ClosingReviewGate';
import type { TurnCompletionDeclaration, TurnHandle } from './TurnCoordinator';
import type { AgentTool, AgentToolSpec } from '../agent/AgentTool';
import type { UnresolvedBlocker, UnresolvedItem } from '@shared/types/unresolvedWork';

const MAX_TEXT = 1_000;

function appendRestoreFailureNotice(text: string, declaration: TurnCompletionDeclaration): string {
  const failures = declaration.captureRestoreFailures;
  if (!failures?.length) return text;
  const summary = failures.map((item) => `${item.source}: ${item.code} (exit: ${item.exit})`).join('; ');
  return `${text}\nHost-recorded capture restoration block: ${summary}.`;
}

/** What the host did while checking this declaration comes first, so the model reads the state it was checked in. */
function withHostNotes(text: string, notes: readonly string[]): string {
  return notes.length ? `${notes.join(' ')}\n${text}` : text;
}

/** Main-owned context controls: small results still keep a durable URI/hash as evidence. */
export const RUNTIME_CONTEXT_TOOL_SPEC: AgentToolSpec = {
  isReadOnly: true,
  concurrency: 'shared',
  isDestructive: false,
  sideEffect: 'session',
  category: 'system',
  requiresApproval: false,
  presentation: { pinEvidence: () => true },
};

function parseUserOverride(
  raw: unknown,
  disposition: string,
  turnHandle: TurnHandle,
): TurnCompletionDeclaration['userOverride'] | undefined {
  if (raw === undefined) return undefined;
  if (disposition !== 'partial' && disposition !== 'blocked') {
    throw new AppError('TURN_COMPLETION_INVALID', 'userOverride requires partial or blocked disposition.');
  }
  if (!raw || typeof raw !== 'object') throw new AppError('TURN_COMPLETION_INVALID', 'userOverride must be an object.');
  const record = raw as Record<string, unknown>;
  const userMessageId =
    typeof record.userMessageId === 'string'
      ? record.userMessageId.trim()
      : turnHandle.eligibleUserOverrideMessages?.().at(-1)?.userMessageId;
  const reason = typeof record.reason === 'string' ? record.reason.trim() : '';
  const waivedChecks = assertWaivableChecks(record.waivedChecks);
  if (!userMessageId || !reason) {
    throw new AppError(
      'TURN_COMPLETION_INVALID',
      'userOverride requires a reason and an eligible post-approval user message.',
    );
  }
  const verifiedUserMessage = turnHandle.verifyUserOverrideMessage?.(userMessageId) ?? null;
  if (!verifiedUserMessage) {
    const eligible = turnHandle.eligibleUserOverrideMessages?.() ?? [];
    throw new AppError(
      'TURN_COMPLETION_INVALID',
      `userOverride.userMessageId ${JSON.stringify(userMessageId)} is not an existing post-approval user message in this session. ${
        eligible.length
          ? `Messages that can be referenced:\n${eligible.map((m) => `- ${m.userMessageId}: "${m.excerpt}"`).join('\n')}\nOmit userMessageId to use the latest.`
          : 'No post-approval user message can be referenced yet; the user must state the decision first.'
      }`,
    );
  }
  return { userMessageId, reason, ...(waivedChecks ? { waivedChecks } : {}), verifiedUserMessage };
}

/** Output values are strings; a structured value is serialized as JSON, as the schema asks the model to do. */
function stringifyOutputs(outputs: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(outputs).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]),
  );
}

function buildDeclaration(
  disposition: TurnCompletionDeclaration['disposition'],
  evidenceRefs: readonly { uri: string; hash: string }[],
  args: Record<string, unknown>,
  turnHandle: TurnHandle,
): TurnCompletionDeclaration {
  const supplied = args.result as
    (Omit<NonNullable<TurnCompletionDeclaration['result']>, 'unresolved'> & { unresolved?: unknown }) | undefined;
  const rawResult = supplied
    ? {
        ...supplied,
        outputs: stringifyOutputs(supplied.outputs),
        unresolved: parseUnresolvedItems(supplied.unresolved ?? []),
      }
    : undefined;
  const userOverride = parseUserOverride(args.userOverride, disposition, turnHandle);
  return {
    disposition,
    evidenceRefs,
    ...(userOverride ? { userOverride } : {}),
    ...(rawResult ? { result: rawResult } : {}),
  };
}

const TURN_COMPLETE_PARAMETERS: AgentTool['parameters'] = {
  type: 'object',
  required: ['disposition'],
  properties: {
    disposition: { type: 'string', enum: ['completed', 'partial', 'blocked', 'budget_paused'] },
    dryRun: {
      type: 'boolean',
      description: 'Preview completion readiness checklist without recording a declaration or running closing review.',
    },
    evidenceRefs: {
      type: 'array',
      description:
        'Exact URI and hash of artifacts supporting this declaration; use the values returned by the artifact tools.',
      items: {
        type: 'object',
        required: ['uri', 'hash'],
        properties: { uri: { type: 'string' }, hash: { type: 'string' } },
      },
    },
    userOverride: {
      type: 'object',
      required: ['reason'],
      additionalProperties: false,
      description:
        'Auditable reference to a human-authored post-approval user message in this session that explicitly directs stopping or waiving remaining checks (only valid for partial or blocked dispositions). Never waive security, sandbox, or integrity checks.',
      properties: {
        userMessageId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Use an exact host-provided reference, or omit to use the latest eligible human input.',
        },
        reason: { type: 'string', minLength: 1, maxLength: 1000 },
        waivedChecks: {
          type: 'array',
          maxItems: 32,
          description:
            'Optional list of remaining checks explicitly waived by the cited user message (never security/sandbox/integrity checks).',
          items: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
    result: {
      type: 'object',
      description:
        'Required for delegated work. For ordinary completed answers without a structured deliverable, omit result.',
      required: [...TURN_RESULT_FIELDS],
      additionalProperties: false,
      properties: {
        summary: { type: 'string', maxLength: 4000 },
        outputs: {
          type: 'object',
          description:
            'Named outputs matching the Task completion requirements. Strings stay as they are; a structured value is serialized as JSON.',
        },
        counterevidence: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 2000 } },
        unresolved: {
          type: 'array',
          maxItems: 32,
          description:
            "One item per remaining piece of work. An item with no real blocker is work to continue now, not a reason to stop; use not_required for work whose result would not change the conclusion or the user's next step.",
          items: {
            type: 'object',
            required: ['gap', 'attempted', 'blocker', 'resumeWhen'],
            additionalProperties: false,
            properties: {
              gap: { type: 'string', maxLength: 1000, description: 'What remains unknown or undone.' },
              attempted: {
                type: 'string',
                maxLength: 1000,
                description: 'What was tried, including failed attempts, or that nothing was tried and why.',
              },
              blocker: {
                type: 'string',
                enum: [...UNRESOLVED_BLOCKERS],
                description:
                  'What prevents it now: capability, permission, budget (limit or deadline), strategy (outside the approved strategy or scope), external (input, device or condition outside this session), or not_required.',
              },
              resumeWhen: {
                type: 'string',
                maxLength: 1000,
                description: 'The concrete condition under which it can proceed.',
              },
            },
          },
        },
        scope: { type: 'string', maxLength: 4000 },
        sideEffects: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 2000 } },
        recoveryState: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 2000 } },
      },
    },
  },
};

export function createTurnCompletionTool(
  turnHandle?: TurnHandle | null,
  validate?: (value: TurnCompletionDeclaration) => void | Promise<void>,
): AgentTool {
  return {
    name: 'turn_complete',
    label: 'Complete Turn',
    description: `Declare turn completion. ${TURN_COMPLETION_SHAPE} Use dryRun: true to preview readiness without spending a closing review attempt. For partial or blocked, supply result.summary and result.unresolved with a real blocker. If the user explicitly takes remaining work out of scope, use blocker strategy and also attach userOverride. In an investigation, save the same waived checks in the delivered report as record.waivedChecks entries with check, reason and the host-provided userMessageId, then cite that report version. Continue useful authorized work and preserve actual failures and limits. In an approved investigation, completed, partial and blocked take effect after an independent closing review accepts them. Call this tool alone in its response.`,
    parameters: TURN_COMPLETE_PARAMETERS,
    permissionHint: 'readonly',
    spec: {
      isReadOnly: true,
      concurrency: 'orchestration-serial',
      isDestructive: false,
      sideEffect: 'session',
      category: 'task',
      requiresApproval: false,
      exemptFromToolCallBudget: true,
    },
    async execute(toolCallId, args, signal) {
      const disposition = args.disposition;
      if (!['completed', 'partial', 'blocked', 'budget_paused'].includes(String(disposition))) {
        throw new AppError(
          'TURN_COMPLETION_INVALID',
          `disposition ${JSON.stringify(disposition)} is not supported; use completed, partial, blocked or budget_paused. A stop is the user's, not a declaration.`,
        );
      }
      const refs = Array.isArray(args.evidenceRefs) ? args.evidenceRefs : [];
      const evidenceRefs = refs.filter(
        (ref): ref is { uri: string; hash: string } =>
          !!ref &&
          typeof ref === 'object' &&
          typeof (ref as Record<string, unknown>).uri === 'string' &&
          typeof (ref as Record<string, unknown>).hash === 'string',
      );
      if (turnHandle) {
        const declaration = buildDeclaration(
          disposition as TurnCompletionDeclaration['disposition'],
          evidenceRefs,
          args,
          turnHandle,
        );
        if (args.dryRun === true) {
          const gaps = await collectCompletionGaps({
            sessionId: turnHandle.eventSink?.sessionId ?? null,
            turnHandle,
            declaration,
            preview: true,
          });
          const eligibleOverrideMessages = turnHandle.eligibleUserOverrideMessages?.() ?? [];
          const overrideSummary = eligibleOverrideMessages.length
            ? `\nEligible userOverride userMessageIds (post-approval):\n${eligibleOverrideMessages.map((m) => `- ${m.userMessageId}: "${m.excerpt}"`).join('\n')}`
            : '';
          const summaryText =
            (gaps.length === 0
              ? `Dry-run readiness passed for ${String(disposition)}. Call turn_complete without dryRun to submit.`
              : `Dry-run readiness found ${gaps.length} gap(s) for ${String(disposition)}:\n${gaps.map((gap) => `- [${gap.id}] ${gap.reason} (${gap.fix})`).join('\n')}`) +
            overrideSummary;
          return {
            content: [{ type: 'text', text: summaryText }],
            details: {
              dryRun: true,
              disposition,
              ready: gaps.length === 0,
              gaps,
              eligibleUserOverrideMessages: eligibleOverrideMessages,
            },
          };
        }
        const gate = turnHandle.closingReview;
        try {
          await validateReviewedDeclaration(gate, declaration, validate);
        } catch (error) {
          const done = turnHandle.takeCompletionNotes();
          if (done.length && error instanceof Error) error.message = `${done.join(' ')}\n${error.message}`;
          throw error;
        }
        const hostNotes = turnHandle.takeCompletionNotes();
        const unresolved = declaration.result?.unresolved ?? [];
        const waivedChecks = declaration.userOverride?.waivedChecks;
        const overrideDetails = declaration.userOverride
          ? {
              userOverride: {
                userMessageId: declaration.userOverride.userMessageId,
                reason: declaration.userOverride.reason,
                ...(waivedChecks?.length ? { waivedChecks } : {}),
              },
            }
          : {};
        const summary = declaration.result?.summary.trim() ? { summary: declaration.result.summary.trim() } : {};
        const restoreFields = declaration.captureRestoreFailures?.length
          ? { captureRestoreFailures: declaration.captureRestoreFailures }
          : {};
        if (gate?.reviews(declaration.disposition)) {
          const decision = await gate.decide(
            declaration,
            toolCallId,
            signal ? AbortSignal.any([signal, turnHandle.signal]) : turnHandle.signal,
          );
          turnHandle.completionDeclaration = decision.accepted ? declaration : null;
          return {
            content: [
              { type: 'text', text: withHostNotes(appendRestoreFailureNotice(decision.text, declaration), hostNotes) },
            ],
            details: {
              disposition,
              ...summary,
              unresolved,
              ...overrideDetails,
              ...restoreFields,
              closingReview: decision.details,
            },
          };
        }
        gate?.noteUnreviewedDeclaration();
        turnHandle.completionDeclaration = declaration;
        return {
          content: [
            {
              type: 'text',
              text: withHostNotes(
                appendRestoreFailureNotice(`Turn completion recorded: ${String(disposition)}.`, declaration),
                hostNotes,
              ),
            },
          ],
          details: { disposition, ...summary, unresolved, ...overrideDetails, ...restoreFields },
        };
      }
      return { content: [{ type: 'text', text: `Turn completion recorded: ${String(disposition)}.` }] };
    },
  };
}

/**
 * The completion checks for one declaration. A refusal listing the same unmet items as the last one, with none of them
 * fixed, is a stall; once the gate pauses the turn for the user, the refusal that reached the limit and every
 * declaration after it tell the investigator why and to report. Only reviewed dispositions are counted.
 */
async function validateReviewedDeclaration(
  gate: ClosingReviewGate | null,
  declaration: TurnCompletionDeclaration,
  validate: ((declaration: TurnCompletionDeclaration) => void | Promise<void>) | undefined,
): Promise<void> {
  const reviewed = gate?.reviews(declaration.disposition) === true;
  if (reviewed && gate.noteDeclaration(declaration.userOverride)) {
    throw new AppError('TURN_COMPLETION_INVALID', gate.pauseNotice());
  }
  try {
    await validate?.(declaration);
  } catch (error) {
    if (!reviewed || !(error instanceof CompletionChecklistError) || !gate.noteRefusedDeclaration(error.gaps))
      throw error;
    error.message = `${error.message}\n${gate.pauseNotice()}`;
    throw error;
  }
}

function unavailableReplayContext(
  sessionId: string | null | undefined,
  projectId: string | null | undefined,
  canRecover: boolean,
) {
  const lease = sessionId ? getGpuContextLease(sessionId) : null;
  const requiresRecovery =
    !!lease && lease.ownerSessionId === sessionId && lease.ownerProjectId === projectId && !!lease.quarantineReason;
  const note = requiresRecovery
    ? 'Replay needs controlled recovery. Use the owning turn’s recoveryAction if available. If runtimeRecovery reported a blocked exit, follow its code and keep the earlier evidence. For an operator recovery, finish the turn first; Restore original position in Capture becomes available after the turn releases control.'
    : sessionId
      ? 'The capture is not open in this session. Ask the user to select the capture and click Open in the Capture section. Preserve the confirmed goal; do not describe internal leases or diagnose a rendering cause.'
      : 'GPU replay identity requires an owning sessionId (no global fallback).';
  return {
    available: false,
    requiresRecovery,
    ...(requiresRecovery && canRecover
      ? { recoveryAction: { tool: 'gpu', arguments: { action: 'capture_recover' } } }
      : {}),
    note,
  };
}

/** The owning session's latest request context and run totals, as fractions and token counts a surface can bind. */
function sessionUsageFacts(sessionId: string) {
  const { usage } = debuggerLlmService.getSessionContextUsage({ sessionId });
  if (!usage) return null;
  return {
    occupiedTokens: usage.occupiedTokens,
    promptBudgetTokens: usage.promptBudgetTokens,
    occupancy: usage.promptBudgetTokens ? usage.occupiedTokens / usage.promptBudgetTokens : null,
    compactionThresholdTokens: usage.compactionThresholdTokens,
    runInputTokens: usage.inputTokens,
    runOutputTokens: usage.outputTokens,
    ...(usage.cumulativeCacheHitRate !== undefined ? { cacheHitRate: usage.cumulativeCacheHitRate / 100 } : {}),
    ...(usage.cumulativeCost !== undefined ? { runCost: usage.cumulativeCost } : {}),
    breakdown: Object.fromEntries((usage.breakdown ?? []).map((entry) => [entry.id, entry.tokens])),
  };
}

/** Who is executing, where and under which permission; only the owning session sees its context usage. */
function executionIdentity(scopeId: string | null, projectId: string | null, cwd: string | null) {
  const permission = runtimePermissionStateService.getSnapshot();
  return {
    sessionId: scopeId,
    scopeId,
    scopeKind: !scopeId
      ? 'none'
      : isSubagentScopeId(scopeId)
        ? 'subagent'
        : isEphemeralScopeId(scopeId)
          ? 'ephemeral'
          : 'session',
    projectId,
    cwd,
    permissionMode: permission.mode,
    permissionRevision: permission.revision,
    usage: scopeId && !isTransientScopeId(scopeId) ? sessionUsageFacts(scopeId) : null,
  };
}

export function createRuntimeContextTool(
  sessionId?: string | null,
  projectId?: string | null,
  canRecover = false,
): AgentTool<Record<string, never>, { available: boolean }> {
  return {
    name: 'runtime_context',
    label: 'Runtime Context',
    description:
      "Read this execution's session, scope, working directory, and live permission mode and revision. Live gpu operations need nothing from it; read it when a plan, a path, a budget or restoration depends on it. The owning session also sees usage: its latest request's context by category (occupancy is a fraction of promptBudgetTokens) and this run's totals. The owning session can see registered capture IDs and its selected device for a plan. When it owns a capture lease, gpu contains replay identity, captureContentSha256, artifact capacity, and frozen CLI deadline controls. The owning General sees captureRestoration once the host signs the entry before live work. This baseline preserves the original position. Use the available gpu schema for live work or delegate it when unavailable. Offline children omit gpu and the baseline. Capacity is a point-in-time snapshot, not a future reservation.",
    pollable: true,
    parameters: {
      type: 'object',
      properties: {},
    },
    permissionHint: 'readonly',
    spec: RUNTIME_CONTEXT_TOOL_SPEC,
    async execute(_toolCallId, _args, _signal, _onUpdate, executionContext) {
      const identity = executionIdentity(sessionId ?? null, projectId ?? null, executionContext?.workspaceRoot ?? null);
      if (executionContext?.excludeGpuLeaseTools) {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(identity, null, 2) }],
          details: { available: true },
        };
      }
      const baseline =
        executionContext?.sessionId === sessionId && executionContext?.projectId === projectId
          ? executionContext?.captureControl?.restorationBaselineFor(executionContext)
          : null;
      const captureRestoration = baseline ? { captureRestoration: baseline } : {};
      const ownedProject =
        sessionId &&
        projectId &&
        !isSubagentScopeId(sessionId) &&
        sessionRecordStore.readSessionRecord(sessionId)?.projectId === projectId
          ? projectWorkspaceStore.getProjectById(projectId)
          : null;
      const state =
        ownedProject && sessionId && projectId
          ? gpuSessionService.snapshotReplayForSession({ sessionId, projectId })
          : null;
      const capturePlanning = ownedProject
        ? {
            inputs: ownedProject.inputs.map((input) => ({
              inputId: input.inputId,
              fileName: input.fileName,
              contentSha256: input.contentSha256 ?? null,
              source: input.source,
            })),
            deviceId: state?.replayDeviceId ?? state?.preparation.targetDeviceId ?? null,
            devicePreparation: state?.preparation.phase ?? 'idle',
          }
        : null;
      const lease = assertGpuContextLeaseOwnership({
        sessionId,
        projectId,
      });
      const runtimeContext = lease?.runtimeContext ?? null;
      if (!runtimeContext || !lease) {
        const gpu = unavailableReplayContext(sessionId, projectId, canRecover);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ...identity,
                  capturePlanning,
                  ...captureRestoration,
                  gpu,
                },
                null,
                2,
              ),
            },
          ],
          details: { available: false, requiresRecovery: gpu.requiresRecovery },
        };
      }
      const ownerSessionId = lease.delegatedFrom ?? sessionId;
      const scope = ownerSessionId && projectId ? { sessionId: ownerSessionId, projectId } : null;
      const opened = scope ? gpuSessionService.snapshotOpenedCaptureForSession(scope) : null;
      const binding = scope
        ? gpuSessionService
            .listBindingsForProject(scope.projectId)
            .find(
              (item) =>
                item.scope.sessionId === scope.sessionId &&
                item.scope.projectId === scope.projectId &&
                item.contextId === runtimeContext.contextId,
            )
        : undefined;
      const captureContentSha256 =
        opened?.status === 'open' &&
        binding &&
        ['ready', 'applying'].includes(binding.phase) &&
        runtimeContext.captureFileId &&
        runtimeContext.replaySessionId &&
        opened.contextId === runtimeContext.contextId &&
        opened.captureFileId === runtimeContext.captureFileId &&
        opened.replaySessionId === runtimeContext.replaySessionId &&
        /^[a-f0-9]{64}$/.test(binding.captureHash ?? '')
          ? binding!.captureHash
          : null;
      const { raw: _openTimePayload, ...runtimeIdentity } = runtimeContext;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ...identity,
                capturePlanning,
                ...captureRestoration,
                gpu: {
                  ...runtimeIdentity,
                  captureContentSha256,
                  hostControls:
                    sessionId && projectId
                      ? readGpuHostControls(
                          {
                            sessionId,
                            projectId,
                            contextId: runtimeContext.contextId,
                            leaseVersion: lease.version,
                          },
                          executionContext,
                        )
                      : null,
                },
              },
              null,
              2,
            ),
          },
        ],
        details: { available: true },
      };
    },
  };
}

/** Parse model-supplied items; any malformed item rejects the whole list. */
export function parseUnresolvedItems(value: unknown): UnresolvedItem[] {
  if (!Array.isArray(value) || value.length > 32)
    throw new AppError('TURN_COMPLETION_INVALID', 'result.unresolved must be an array of at most 32 items.');
  return value.map((item, index) => {
    const record = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : null;
    const text = (field: string) => {
      const raw = record?.[field];
      if (typeof raw !== 'string' || !raw.trim() || raw.length > MAX_TEXT) {
        throw new AppError(
          'TURN_COMPLETION_INVALID',
          `result.unresolved[${index}].${field} must be a non-empty string of at most ${MAX_TEXT} characters.`,
        );
      }
      return raw.trim();
    };
    const blocker = record?.blocker;
    if (!UNRESOLVED_BLOCKERS.includes(blocker as UnresolvedBlocker)) {
      throw new AppError(
        'TURN_COMPLETION_INVALID',
        `result.unresolved[${index}].blocker must be one of ${UNRESOLVED_BLOCKERS.join(', ')}. An item without a real blocker is work to continue, not a reason to stop.`,
      );
    }
    return {
      gap: text('gap'),
      attempted: text('attempted'),
      blocker: blocker as UnresolvedBlocker,
      resumeWhen: text('resumeWhen'),
    };
  });
}
