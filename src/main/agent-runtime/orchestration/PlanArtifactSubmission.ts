/**
 * PlanArtifactSubmission — executes one plan_artifact call in named phases: read the submission, check the planning
 * turn, freeze the investigation contract (what the work owes, its capture scope and review), then write the live
 * plan and wait for the user's review. Every failure becomes an error tool result for the model.
 */

import { AppError, errorCodeOf } from '@shared/errors/appError';
import {
  INVESTIGATION_DELIVERABLES,
  INVESTIGATION_VERIFICATION_TARGETS,
  type InvestigationDeliverable,
  type InvestigationVerificationTarget,
} from '@shared/types/renderdocInvestigation';
import { isHandoffContinueAction } from '../interactions/handoffSurface';
import { agentPlanReviewRequestService } from '../interactions/AgentPlanReviewRequestService';
import { assertDeclaredHandoffForPlan } from '../interactions/applyDeclaredHandoff';
import { composePlanMarkdown, planArtifactWriter, sectionsFromMarkdown } from '../../sessions/run/sessionPlanArtifact';
import { planReviewStateStore } from '../../sessions/run/PlanReviewStateStore';
import { projectWorkspaceStore, sessionRecordStore } from '../../sessions/store/sessionStores';
import { prepareInvestigationPlan } from '../../rdc/prepareInvestigationPlan';
import { RequiredOutputsSchema, type RequiredOutput } from '../../sessions/run/investigationPlanContract';
import { rdcSessionService } from '../../rdc/RdcSessionService';
import { delegationTraceStore } from '../workTrace/DelegationTraceStore';
import { settingsService } from '../../settings/settings-core/SettingsService';
import { listUnfinishedDirectTasks } from './DirectTaskTurnLifecycle';
import type { AgentRole } from '@shared/types/agent';
import type { ToolCallContent, ToolResultMessage } from '../core/types';
import type { TurnHandle } from './TurnCoordinator';
import type { ActiveTurnLookup, ToolExecutorRuntimeContext } from './orchestratorTypes';

/** One plan_artifact call: the call, the submitting Agent and the turn's runtime context. */
export interface PlanArtifactToolCall {
  toolCall: ToolCallContent;
  agentId: AgentRole;
  runtimeContext: ToolExecutorRuntimeContext | undefined;
  signal?: AbortSignal;
  onExecutionStart?: () => void;
}

export interface PlanArtifactCall extends PlanArtifactToolCall {
  activeTurns: ActiveTurnLookup;
}

/** A validated submission inside an active conversation interaction bridge and session. */
interface PlanSubmission {
  args: Record<string, unknown>;
  title: string;
  content: string;
  summary: string[];
  sessionId: string;
  turnId: string;
  eventContext: NonNullable<ToolExecutorRuntimeContext['eventContext']>;
  runtimeContext: ToolExecutorRuntimeContext;
  handoffOptions: Array<{ label: string; agent: string; labelTranslations?: Record<string, string> }>;
}

type PlanInvestigation = Awaited<ReturnType<typeof prepareInvestigationPlan>> | null;

export async function executePlanArtifact(call: PlanArtifactCall): Promise<ToolResultMessage> {
  try {
    const submission = readPlanSubmission(call);
    const turnHandle = await checkPlanningTurn(call, submission);
    const investigation = await freezePlanInvestigation(submission);
    const knowledge = planKnowledgeRetrieval(submission);
    return await submitPlanForReview(call, submission, turnHandle, investigation, knowledge);
  } catch (error) {
    const code = errorCodeOf(error);
    return {
      role: 'toolResult',
      toolCallId: call.toolCall.id,
      toolName: call.toolCall.name,
      content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
      isError: true,
      details:
        error instanceof Error && error.name === 'AbortError' ? { reason: 'abort' } : code ? { code } : undefined,
      timestamp: Date.now(),
    };
  }
}

/** Title, a 1-4 line summary and content, an interaction bridge, a session and a declared continue handoff. */
function readPlanSubmission(call: PlanArtifactCall): PlanSubmission {
  const { toolCall, runtimeContext } = call;
  const args = toolCall.arguments;
  const title = typeof args.title === 'string' ? args.title.trim() : '';
  const content = typeof args.content === 'string' ? args.content.trim() : '';
  const summary = Array.isArray(args.summary)
    ? args.summary.map((line) => (typeof line === 'string' ? line.trim() : '')).filter(Boolean)
    : [];
  if (!title || !content || summary.length < 1 || summary.length > 4) {
    throw new Error('plan_artifact requires title, 1-4 summary lines, and content.');
  }
  if (!runtimeContext?.eventContext || !runtimeContext.turnId) {
    throw new Error('plan_artifact requires an active conversation interaction bridge.');
  }
  const sessionId = runtimeContext.sessionId ?? null;
  if (!sessionId) {
    throw new Error('plan_artifact requires an active session.');
  }
  const handoffOptions = (runtimeContext.effectivePlan?.profileHandoffs ?? [])
    .filter((handoff) => isHandoffContinueAction(handoff) && handoff.label.trim() && handoff.agent.trim())
    .map((handoff) => ({
      label: handoff.label.trim(),
      agent: handoff.agent.trim(),
      ...(handoff.labelTranslations ? { labelTranslations: { ...handoff.labelTranslations } } : {}),
    }));
  if (handoffOptions.length === 0) {
    throw new AppError('PLAN_REVIEW_NO_HANDOFF', 'plan_artifact requires a declared continue handoff on this profile.');
  }
  return {
    args,
    title,
    content,
    summary,
    sessionId,
    turnId: runtimeContext.turnId,
    eventContext: runtimeContext.eventContext,
    runtimeContext,
    handoffOptions,
  };
}

/** The planning turn must still be the active one, with every direct Task it ran settled. */
async function checkPlanningTurn(call: PlanArtifactCall, submission: PlanSubmission): Promise<TurnHandle | null> {
  const turnHandle = call.activeTurns.getActiveTurn(submission.sessionId);
  if (turnHandle) {
    if (turnHandle.turnId !== submission.turnId)
      throw new AppError('PLAN_TURN_CHANGED', 'the planning turn is no longer active.');
    const unfinished = await listUnfinishedDirectTasks({
      sessionId: submission.sessionId,
      turnId: turnHandle.turnId,
      generation: turnHandle.generation,
    });
    if (unfinished.length) {
      throw new AppError(
        'PLAN_DIRECT_TASKS_UNSETTLED',
        `Plan approval ends this planning turn, but direct Tasks are still active: ${unfinished.map((item) => item.taskId).join(', ')}. Settle each with its actual result before submitting the plan. Do not claim that approval has already happened; keep work that begins after approval pending, and do not make it depend on a blocked planning task merely waiting for approval.`,
      );
    }
  }
  return turnHandle;
}

/** What the plan hands over beside its report: what the Mission declares for this request and what settings require. */
function planDeliverables(
  declared: unknown,
  sourcePlan: ToolExecutorRuntimeContext['effectivePlan'],
): InvestigationDeliverable[] {
  if (declared === undefined) return [...(sourcePlan?.investigationDeliverables ?? [])];
  if (!sourcePlan || sourcePlan.completionContract !== 'investigation-report') {
    throw new AppError('PLAN_INVESTIGATION_INVALID', 'deliverables requires an investigation plan.');
  }
  const known: readonly unknown[] = INVESTIGATION_DELIVERABLES;
  if (!Array.isArray(declared) || declared.some((entry) => !known.includes(entry))) {
    throw new AppError(
      'PLAN_INVESTIGATION_INVALID',
      `deliverables may list only ${INVESTIGATION_DELIVERABLES.join(', ')}.`,
    );
  }
  const listed = new Set<unknown>([...declared, ...sourcePlan.investigationDeliverables]);
  return INVESTIGATION_DELIVERABLES.filter((deliverable) => listed.has(deliverable));
}

/** What an investigation plan owes: required for an investigation plan, refused for any other. */
function planRequiredOutputs(
  declared: unknown,
  sourcePlan: ToolExecutorRuntimeContext['effectivePlan'],
): RequiredOutput[] | null {
  const investigation = sourcePlan?.completionContract === 'investigation-report';
  if (!investigation) {
    if (declared !== undefined)
      throw new AppError('PLAN_INVESTIGATION_INVALID', 'requiredOutputs requires an investigation plan.');
    return null;
  }
  const parsed = RequiredOutputsSchema.safeParse(declared);
  if (!parsed.success)
    throw new AppError(
      'PLAN_INVESTIGATION_INVALID',
      `requiredOutputs must list 1-32 outputs, each with a distinct key, kind text or evidence, and a description for the user: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  return parsed.data;
}

/** The Agent a Mission hands knowledge and web retrieval to. */
const KNOWLEDGE_RETRIEVAL_PROFILE_ID = 'researcher';

/**
 * An investigation plan states its knowledge retrieval for the person reviewing it. When the Mission can delegate to
 * researcher, one researcher run must have ended in this session first; how it ended does not matter, so an empty or
 * failed search never blocks planning, and the plan says so.
 */
function planKnowledgeRetrieval(submission: PlanSubmission): { heading: string; text: string } | null {
  const { args, sessionId, runtimeContext } = submission;
  const sourcePlan = runtimeContext.effectivePlan;
  if (sourcePlan?.completionContract !== 'investigation-report') {
    if (args.knowledgeRetrieval !== undefined)
      throw new AppError('PLAN_INVESTIGATION_INVALID', 'knowledgeRetrieval requires an investigation plan.');
    return null;
  }
  const text = typeof args.knowledgeRetrieval === 'string' ? args.knowledgeRetrieval.trim() : '';
  if (!text)
    throw new AppError(
      'PLAN_KNOWLEDGE_RETRIEVAL_MISSING',
      'an investigation plan states its knowledge retrieval in knowledgeRetrieval: what was searched (the knowledge base, and the web if researcher went there), what matched and how far it applies to this capture, or that nothing matched or the search failed.',
    );
  if (
    sourcePlan.profileDelegates.includes(KNOWLEDGE_RETRIEVAL_PROFILE_ID) &&
    !delegationTraceStore.endedDelegationProfiles(sessionId).has(KNOWLEDGE_RETRIEVAL_PROFILE_ID)
  )
    throw new AppError(
      'PLAN_KNOWLEDGE_RETRIEVAL_MISSING',
      'delegate the knowledge search to researcher and let it finish before submitting the plan; an empty or failed search counts once it has ended, and the plan says what happened.',
    );
  const heading = settingsService.snapshot().user.appearance.language === 'en' ? 'Knowledge' : '历史知识';
  return { heading, text };
}

/** Freeze the investigation mission and the capture identities used for comparison and restoration. */
async function freezePlanInvestigation(submission: PlanSubmission): Promise<PlanInvestigation> {
  const { args, sessionId, runtimeContext } = submission;
  const sourcePlan = runtimeContext.effectivePlan;
  if (args.captureScope !== undefined && (!sourcePlan || sourcePlan.completionContract !== 'investigation-report')) {
    throw new AppError('PLAN_CAPTURE_SCOPE_INVALID', 'capture scope requires an investigation plan.');
  }
  let verificationTarget: InvestigationVerificationTarget | undefined;
  if (args.verificationTarget !== undefined) {
    if (!sourcePlan || sourcePlan.completionContract !== 'investigation-report') {
      throw new AppError('PLAN_INVESTIGATION_INVALID', 'verificationTarget requires an investigation plan.');
    }
    if (
      typeof args.verificationTarget !== 'string' ||
      !(INVESTIGATION_VERIFICATION_TARGETS as readonly string[]).includes(args.verificationTarget)
    ) {
      throw new AppError(
        'PLAN_INVESTIGATION_INVALID',
        `verificationTarget must be one of ${INVESTIGATION_VERIFICATION_TARGETS.join(', ')}.`,
      );
    }
    verificationTarget = args.verificationTarget as InvestigationVerificationTarget;
  }
  const deliverables = planDeliverables(args.deliverables, sourcePlan);
  const requiredOutputs = planRequiredOutputs(args.requiredOutputs, sourcePlan);
  return requiredOutputs && sourcePlan?.investigationMission
    ? await prepareInvestigationPlan({
        mission: sourcePlan.investigationMission,
        verificationTarget,
        deliverables,
        requiredOutputs,
        sessionId,
        projectId: runtimeContext.projectId ?? sourcePlan.projectId,
        captureScope: args.captureScope,
        host: {
          sessionProjectId: (id) => sessionRecordStore.readSessionRecord(id)?.projectId ?? null,
          project: (id) => projectWorkspaceStore.getProjectById(id),
          replayState: (owner, projectId) =>
            rdcSessionService.snapshotReplayForSession({ sessionId: owner, projectId }),
        },
      })
    : null;
}

/** The declared handoffs must accept the plan; then the live plan is written and the user reviews it. */
async function submitPlanForReview(
  call: PlanArtifactCall,
  submission: PlanSubmission,
  turnHandle: TurnHandle | null,
  investigation: PlanInvestigation,
  knowledge: { heading: string; text: string } | null,
): Promise<ToolResultMessage> {
  const { toolCall, agentId } = call;
  const { runtimeContext, sessionId, title, summary, content, handoffOptions } = submission;
  for (const handoff of handoffOptions)
    assertDeclaredHandoffForPlan({
      sourceAgentId: agentId,
      projectRoot: runtimeContext.projectRootPath ?? runtimeContext.effectivePlan?.projectRootPath ?? null,
      handoff,
      investigation: investigation !== null,
    });
  const markdown = composePlanMarkdown({ title, summary, content, investigation, knowledge });
  if (turnHandle) turnHandle.approvedPlan = null;
  call.onExecutionStart?.();
  const written = planArtifactWriter.writeLivePlan(sessionId, markdown);
  const revision = planReviewStateStore.beginRevision(sessionId, submission.turnId);
  const planReview = {
    planId: revision.planId,
    revision: revision.revision,
    uri: written.uri,
    hash: written.hash,
    title,
    summary,
    sections: sectionsFromMarkdown(markdown),
    status: 'awaiting' as const,
    handoffOptions,
    ...(investigation?.mission ? { investigationMission: investigation.mission } : {}),
    ...(investigation?.verificationTarget ? { verificationTarget: investigation.verificationTarget } : {}),
    ...(investigation?.deliverables ? { deliverables: investigation.deliverables } : {}),
  };
  const answer = await agentPlanReviewRequestService.request({
    agentId,
    sessionId,
    turnId: submission.turnId,
    toolCallId: toolCall.id,
    planReview,
    turnHandle,
    context: submission.eventContext,
    onEvent: runtimeContext.onEvent,
    signal: call.signal,
  });
  return {
    role: 'toolResult',
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    content: [{ type: 'text', text: answer }],
    isError: false,
    timestamp: Date.now(),
  };
}
