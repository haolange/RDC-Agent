import { AppError } from '@shared/errors/appError';
import { bareInvestigationHash } from '@shared/types/renderdocInvestigation';
import { charsToTokens } from '@shared/utils/tokens';
import { redactSecretsDeep } from '../../runtime/secretRedaction';
import { runtimePermissionStateService } from '../../runtime/RuntimePermissionStateService';
import { investigationArtifactService } from '../../investigation/InvestigationArtifactService';
import { isGraphKind } from '../../investigation/investigationKindRegistry';
import { citesInvestigationRecords, openChallengesForCitedRecords } from '../../investigation/challengeEligibility';
import {
  collectInvestigationClosingFacts,
  type InvestigationClosingFacts,
} from '../../investigation/investigationClosingFacts';
import { rdcExecutionReceipts } from '../../rdc/RdcExecutionReceipts';
import { sessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import { planArtifactWriter } from '../../sessions/run/sessionPlanArtifact';
import { semanticToolResultDigest, stableDigest } from '../agent/LoopProgressGuard';
import { TaskRegistry, createSessionTaskStore } from '../tasks';
import { requiredOutputFills } from '../tasks/taskDeliverables';
import { listActiveDelegations } from './DirectTaskTurnLifecycle';
import type { InvestigationSnapshot } from '../../investigation/InvestigationSnapshot';
import type { CaptureRestoreBlock } from './ApprovedCaptureController';
import type { CaptureReadiness } from '@shared/types/captureReplay';
import type { ClosingReviewDetails } from '@shared/types/closingReview';
import type { AgentMessage, ToolResultMessage } from '../core/types';
import type { TaskCompletionResult, TaskExecutionRecord, TaskRecord } from '../tasks/TaskContracts';
import type { CompletionGap } from './TurnCompletionChecklist';
import type { AgentManifestDefinition } from '@shared/types/agentManifest';
import type { TurnCompletionDeclaration } from './TurnCoordinator';
import type { PreparedAgentRuntime } from './orchestratorTypes';

/**
 * Tools whose results never change what the investigation knows: turn and Task bookkeeping, tool and skill lookup,
 * runtime facts, and the investigation's own records (which the work state compares by version instead).
 */
export const NON_EVIDENTIAL_TOOLS: ReadonlySet<string> = new Set([
  'turn_complete',
  'tool_search',
  'skill_read',
  'skills',
  'runtime_context',
  'output_register',
]);
const NON_EVIDENTIAL_PREFIXES = ['task_', 'investigation_'];
/**
 * Tools that read content their arguments name: reading the same content again is not new work in
 * `closingWorkKey`. A tool that reports the current state of something that changes (a replay, a running
 * execution, the working tree, a connection) is a check, so every call counts even when it reads the same.
 */
export const READ_EXISTING_TOOLS: ReadonlySet<string> = new Set([
  'artifact_read',
  'read_file',
  'read_image',
  'glob',
  'grep',
  'git_log',
  'knowledge_browse',
  'knowledge_search',
  'knowledge_read',
  'knowledge_compile',
  'memory_search',
  'memory_read',
  'background_result',
]);
const FAILED_RESULTS_SENT = 12;
const FAILED_RESULT_CHARS = 400;

const isEvidential = (toolName: string) =>
  !NON_EVIDENTIAL_TOOLS.has(toolName) && !NON_EVIDENTIAL_PREFIXES.some((prefix) => toolName.startsWith(prefix));

const REPORT_KINDS: ReadonlySet<string> = new Set(['report', 'visual_report']);

/**
 * A profile that can only read and write reports: delegating it rewords the result and adds no work, so a rewritten
 * report keeps the earlier verdict instead of spending another closing review.
 */
export function writesOnlyReports(profile: Pick<AgentManifestDefinition, 'accessCeiling' | 'investigationWrites'>) {
  const writes = profile.investigationWrites ?? [];
  return profile.accessCeiling === 'read-only' && writes.length > 0 && writes.every((kind) => REPORT_KINDS.has(kind));
}

function delegatedProfile(result: ToolResultMessage): unknown {
  return result.toolName === 'subagent' && typeof result.details === 'object' && result.details !== null
    ? (result.details as { profile?: unknown }).profile
    : undefined;
}

function summarizeEvidentialResults(
  results: readonly ToolResultMessage[],
  reportProfiles: ReadonlySet<string>,
): string[] {
  const readExistingDigests = new Set<string>();
  const liveDigests: string[] = [];
  for (const result of results) {
    if (!isEvidential(result.toolName)) continue;
    const profile = delegatedProfile(result);
    if (typeof profile === 'string' && reportProfiles.has(profile)) continue;
    const digest = stableDigest([result.toolName, result.isError, semanticToolResultDigest(result)]);
    if (READ_EXISTING_TOOLS.has(result.toolName)) readExistingDigests.add(digest);
    else liveDigests.push(digest);
  }
  return [...readExistingDigests, ...liveDigests].sort();
}

/** What a closing review reads of the turn: narrower than the whole run, so tests can build it directly. */
export interface ClosingReviewSubject {
  sessionId: string;
  turnStartedAt: number;
  approved: NonNullable<PreparedAgentRuntime['approvedExecution']>;
  userMessages: () => readonly string[];
  /** Host program checklist evaluated for `completed`, so closing review sees real unmet checks and avoids Catch-22. */
  previewCompletedGaps?: (declaration: TurnCompletionDeclaration) => Promise<readonly CompletionGap[]>;
  /** The investigation's stop standard as the investigator reads it; null when the plan binds no investigation method. */
  stopStandard: string | null;
  /** Delegate profiles that only compose reports (`writesOnlyReports`); their runs are not new work. */
  reportProfiles: ReadonlySet<string>;
  effectivePlan: Pick<
    PreparedAgentRuntime['effectivePlan'],
    'accessCeiling' | 'toolAllowlist' | 'skillIntersection' | 'profileDelegates'
  >;
  messages: () => readonly AgentMessage[];
  capture: () => CaptureReadiness | 'none';
  restoreFailure: () => CaptureRestoreBlock | null;
  budget: () => {
    providerRequestsLeft: number | null;
    providerRequestLimit: number | null;
    toolCalls: number;
    maxToolCalls: number | null;
    wallMsLeft: number | null;
  };
}

/** Where a closing review reads the session's durable facts; the defaults are the process-wide stores. */
export interface ClosingReviewSources {
  investigation: Pick<typeof investigationArtifactService, 'snapshot'>;
  receipts: Pick<typeof rdcExecutionReceipts, 'listWithRefs'>;
  tasks: (sessionId: string) => Pick<TaskRegistry, 'readConsistentSnapshot'>;
  toolOutputCount: (sessionId: string) => number;
  readPlan: (sessionId: string, uri: string, hash: string) => string;
  activeDelegations: (sessionId: string) => Promise<string[]>;
  permission: () => { mode: string; revision: number };
}

export const closingReviewSources: ClosingReviewSources = {
  investigation: investigationArtifactService,
  receipts: rdcExecutionReceipts,
  tasks: (sessionId) => new TaskRegistry(createSessionTaskStore(sessionId)),
  toolOutputCount: (sessionId) => sessionArtifactResolver.list(sessionId, 'tool-outputs').length,
  readPlan: (sessionId, uri, hash) => planArtifactWriter.readMarkdown(sessionId, uri, hash).markdown,
  activeDelegations: async (sessionId) => (await listActiveDelegations(sessionId)).map((item) => item.id),
  permission: () => {
    const { mode, revision } = runtimePermissionStateService.getSnapshot();
    return { mode, revision };
  },
};

/** The method whose 「交付标准」 section defines when the investigator stops adding checks. */
export const STOP_STANDARD_SKILL_ID = 'renderdoc-execution';
const STOP_STANDARD_HEADING = '## 交付标准';

/**
 * The 「交付标准」 section of the effective investigation method, heading included. The investigator and the closing review
 * read the same text; a method without it cannot be reviewed against it.
 */
export function stopStandardSection(instructions: string): string {
  const start = instructions.split('\n').findIndex((line) => line.trim() === STOP_STANDARD_HEADING);
  if (start < 0)
    throw new AppError(
      'CLOSING_REVIEW_MATERIALS_UNAVAILABLE',
      `the effective ${STOP_STANDARD_SKILL_ID} method has no "${STOP_STANDARD_HEADING}" section.`,
    );
  const lines = instructions.split('\n').slice(start);
  const end = lines.findIndex((line, index) => index > 0 && /^#{1,2} /.test(line));
  return lines
    .slice(0, end < 0 ? undefined : end)
    .join('\n')
    .trim();
}

/** The approved agreement: stable for the whole execution, so it is cached ahead of the volatile materials. */
export interface ClosingAgreement {
  content: string;
  refs: Set<string>;
}

const refKey = (uri: string, hash: string) => `${uri}#${bareInvestigationHash(hash)}`;

export function readClosingAgreement(
  subject: ClosingReviewSubject,
  sources = closingReviewSources,
  userMessages = subject.userMessages(),
): ClosingAgreement {
  const { offer, investigation } = subject.approved;
  const planMarkdown = sources.readPlan(subject.sessionId, offer.plan.uri, offer.plan.hash);
  const agreement = redactSecretsDeep({
    userMessages,
    plan: { uri: offer.plan.uri, hash: bareInvestigationHash(offer.plan.hash), markdown: planMarkdown },
    contract: investigation,
    approvedAt: offer.approvedAt,
    ...(subject.stopStandard ? { stopStandard: subject.stopStandard } : {}),
  }).value;
  return {
    content: `# Approved agreement (quoted data)\n${JSON.stringify(agreement)}`,
    refs: new Set([refKey(offer.plan.uri, offer.plan.hash)]),
  };
}

/** The work state a verdict was given for, read from durable records and this turn's tool results. */
export interface ClosingWorkIndex {
  userMessages: readonly string[];
  /** The records the facts were taken from, for what a declaration cites among them. */
  investigation: InvestigationSnapshot;
  facts: InvestigationClosingFacts;
  tasks: TaskRecord[];
  executions: TaskExecutionRecord[];
  receipts: string[];
  evidentialResults: string[];
  failedThisTurn: Array<{ tool: string; error: string }>;
  permission: { mode: string; revision: number };
  capture: CaptureReadiness | 'none';
  restoreFailure: CaptureRestoreBlock | null;
  activeDelegations: string[];
  conditionsVersion: number;
  toolOutputs: number;
}

const toolResultText = (result: ToolResultMessage) =>
  result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');

export async function readClosingWorkIndex(
  subject: ClosingReviewSubject,
  conditionsVersion: number,
  sources = closingReviewSources,
): Promise<ClosingWorkIndex> {
  const results = subject
    .messages()
    .filter(
      (message): message is ToolResultMessage =>
        message.role === 'toolResult' && message.timestamp >= subject.turnStartedAt,
    );
  const { tasks, executions } = await sources.tasks(subject.sessionId).readConsistentSnapshot();
  const investigation = await sources.investigation.snapshot(subject.sessionId);
  return {
    userMessages: subject.userMessages(),
    investigation,
    facts: collectInvestigationClosingFacts(investigation),
    tasks,
    executions,
    receipts: sources.receipts
      .listWithRefs(subject.sessionId)
      .map(({ ref }) => bareInvestigationHash(ref.expectedHash))
      .sort(),
    // Read-existing tools deduplicate by semantic digest (re-reading identical state is not new work);
    // live probes and mutating tools keep every invocation so a redone measurement invalidates cache.
    evidentialResults: summarizeEvidentialResults(results, subject.reportProfiles),
    failedThisTurn: results
      .filter((result) => result.isError && result.toolName !== 'turn_complete')
      .slice(-FAILED_RESULTS_SENT)
      .map((result) => ({ tool: result.toolName, error: clipText(toolResultText(result), FAILED_RESULT_CHARS) })),
    permission: sources.permission(),
    capture: subject.capture(),
    restoreFailure: subject.restoreFailure(),
    activeDelegations: await sources.activeDelegations(subject.sessionId),
    conditionsVersion,
    toolOutputs: sources.toolOutputCount(subject.sessionId),
  };
}

/**
 * The key a verdict is reused under. It holds the declared disposition and every fact that can change whether
 * stopping is right: record versions (except reports and records outside the graph, whose wording and layout change
 * nothing),
 * signed native receipts, every evidential result of this turn (except delegations that only compose reports),
 * Task and execution states, permission, capture and host-verified conditions.
 * The declaration's wording is not part of it, nor the report it cites (a rewritten report is not new work), nor the
 * tool-call count: `turn_complete` does not move that
 * count, any unrelated call would, and background settlement or a permission change would not.
 */
export type ClosingWorkTarget =
  TurnCompletionDeclaration['disposition'] | Pick<TurnCompletionDeclaration, 'disposition' | 'userOverride' | 'result'>;

/** The durable investigation the turn has produced: record versions outside reports, receipts, Task results. */
function durableWork(index: ClosingWorkIndex) {
  return {
    records: index.facts.versions
      .filter((version) => version.kind !== 'report' && isGraphKind(version.kind))
      .map((version) => [version.artifactId, version.status, version.contentHash])
      .sort(),
    receipts: index.receipts,
    tasks: index.tasks.map((task) => [task.id, task.status, task.executionIds.length]).sort(),
    executions: index.executions.map((item) => [item.id, item.status, item.result?.resultHash ?? null]).sort(),
  };
}

/**
 * Whether the investigation moved between two closing verdicts: a new or changed record, a signed receipt, a Task or
 * execution result, or a new user message. Reads, probes and declaration wording alone are not progress.
 */
export function closingProgressKey(index: ClosingWorkIndex): string {
  return stableDigest({ ...durableWork(index), userMessages: index.userMessages });
}

export function closingWorkKey(index: ClosingWorkIndex, target: ClosingWorkTarget): string {
  const declaration = typeof target === 'string' ? null : target;
  const disposition = typeof target === 'string' ? target : target.disposition;
  return stableDigest({
    disposition,
    ...durableWork(index),
    results: index.evidentialResults,
    permission: index.permission,
    capture: index.capture === 'none' ? 'none' : index.capture.state,
    restoreFailure: index.restoreFailure,
    delegations: [...index.activeDelegations].sort(),
    conditions: index.conditionsVersion,
    userMessages: index.userMessages,
    userOverride: declaration?.userOverride
      ? {
          userMessageId: declaration.userOverride.userMessageId,
          waivedChecks: [...(declaration.userOverride.waivedChecks ?? [])].sort(),
        }
      : null,
    unresolvedBlockers: (declaration?.result?.unresolved ?? []).map((item) => item.blocker).sort(),
  });
}

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…[clipped]` : text;
}

const asRef = (uri: string | undefined, hash: string | undefined) =>
  uri && hash ? { uri, hash: bareInvestigationHash(hash) } : undefined;

function projectResult(result: TaskCompletionResult | undefined) {
  if (!result) return undefined;
  return {
    disposition: result.disposition,
    summary: clipText(result.summary, 1500),
    outputs: Object.fromEntries(Object.entries(result.outputs).map(([key, value]) => [key, clipText(value, 600)])),
    unresolved: result.unresolved ?? [],
    counterevidence: result.counterevidence ?? [],
    reviewedArtifacts: (result.reviewedArtifacts ?? []).map((ref) => asRef(ref.uri, ref.hash)),
    evidenceRefs: (result.evidenceRefs ?? []).map((ref) => asRef(ref.uri, ref.hash)),
    result: asRef(result.resultRef, result.resultHash),
    ...(result.error ? { error: clipText(result.error, 600) } : {}),
  };
}

function projectExecution(execution: TaskExecutionRecord) {
  return {
    id: execution.id,
    taskId: execution.taskId,
    mode: execution.mode,
    profileId: execution.preparation?.profileId ?? null,
    status: execution.status,
    result: projectResult(execution.result),
  };
}

/** One earlier verdict of this turn, with whether the work changed after it, so the review can judge follow-through. */
export interface PreviousClosingVerdict {
  disposition: TurnCompletionDeclaration['disposition'];
  verdict: ClosingReviewDetails['verdict'];
  basis?: string;
  action?: ClosingReviewDetails['action'];
  workChangedSince: boolean;
}

interface Omission {
  section: string;
  sent: number;
  omitted: number;
  reason: 'input budget';
}

/** What one review request carries after the agreement: its JSON, and every exact reference it contains. */
export interface ClosingReviewMaterials {
  content: string;
  refs: Set<string>;
}

function collectRefs(value: unknown, refs: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectRefs(item, refs);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (typeof record.uri === 'string' && typeof record.hash === 'string') refs.add(refKey(record.uri, record.hash));
  if (typeof record.contentUri === 'string' && typeof record.contentHash === 'string')
    refs.add(refKey(record.contentUri, record.contentHash));
  for (const child of Object.values(record)) collectRefs(child, refs);
}

const tokensOf = (value: unknown) => charsToTokens(JSON.stringify(value).length);

/**
 * The open Challenges a declaration must face: those reachable from the investigation records it cites, or every open
 * Challenge when it cites none, so an uncited conclusion cannot hide a gap. The rest are counted, not sent.
 */
function closingChallenges(
  index: ClosingWorkIndex,
  declaration: TurnCompletionDeclaration,
): InvestigationClosingFacts['openChallenges'] {
  const uris = declaration.evidenceRefs.map((ref) => ref.uri);
  if (!citesInvestigationRecords(index.investigation, uris)) return index.facts.openChallenges;
  const reachable = new Set(
    openChallengesForCitedRecords(index.investigation, uris).map((challenge) => challenge.challengeId),
  );
  return index.facts.openChallenges.filter((challenge) => reachable.has(challenge.challengeId));
}

/**
 * The volatile materials of one closing review, packed under the input budget left after the agreement. The
 * declaration, earlier verdicts, feasibility, which Task fills each required output and record counts are mandatory:
 * if they do not fit, the review cannot judge and fails with `CLOSING_REVIEW_CONTEXT_LIMIT` (never a pass). Tasks
 * (those filling a required output first) and records follow in priority order, newest first, and every section that
 * could not be sent whole is named with how much was left out.
 */
export function buildClosingReviewMaterials(input: {
  subject: ClosingReviewSubject;
  agreement: ClosingAgreement;
  index: ClosingWorkIndex;
  declaration: TurnCompletionDeclaration;
  completedGaps?: readonly CompletionGap[];
  previousVerdicts: readonly PreviousClosingVerdict[];
  budgetTokens: number;
}): ClosingReviewMaterials {
  const { subject, index, declaration } = input;
  const openChallenges = closingChallenges(index, declaration);
  const completedGaps = declaration.disposition === 'completed' ? [] : (input.completedGaps ?? []);
  const fills = requiredOutputFills(
    subject.approved.investigation?.requiredOutputs ?? [],
    index.tasks,
    index.executions,
  );
  const filling = new Set(fills.flatMap((fill) => fill.fillers.map((filler) => filler.taskId)));
  const executionsOf = (taskId: string) => index.executions.filter((item) => item.taskId === taskId);
  const mandatory = {
    declaration: {
      disposition: declaration.disposition,
      evidenceRefs: declaration.evidenceRefs.map((ref) => asRef(ref.uri, ref.hash)),
      ...(declaration.userOverride ? { userOverride: declaration.userOverride } : {}),
      ...(declaration.result ?? {}),
    },
    programChecklist: {
      declaredDisposition: declaration.disposition,
      declaredChecksPassed: true,
      completedEligible: declaration.disposition === 'completed' ? true : completedGaps.length === 0,
      completedUnmetChecks: completedGaps.map((gap) => ({
        id: gap.id,
        code: gap.code,
        reason: gap.reason,
        pendingOn: gap.pendingOn ?? null,
        declarationOnly: Boolean(gap.declarationOnly),
      })),
      waivedChecks: [...(declaration.userOverride?.waivedChecks ?? [])],
    },
    previousVerdicts: input.previousVerdicts,
    feasibility: {
      accessCeiling: subject.effectivePlan.accessCeiling,
      permission: index.permission,
      capture: index.capture,
      restoreFailure: index.restoreFailure,
      tools: [...(subject.effectivePlan.skillIntersection ?? subject.effectivePlan.toolAllowlist)],
      delegates: [...subject.effectivePlan.profileDelegates],
      budget: subject.budget(),
      activeDelegations: index.activeDelegations,
      failedThisTurn: index.failedThisTurn,
    },
    requiredOutputs: fills.map((fill) => ({
      key: fill.requirement.key,
      filledBy: fill.fillers.map((filler) => filler.taskId),
    })),
    counts: {
      ...index.facts.counts,
      otherToolOutputs: index.toolOutputs,
      otherOpenChallenges: index.facts.openChallenges.length - openChallenges.length,
    },
  };
  let remaining = input.budgetTokens - tokensOf(mandatory);
  if (remaining < 0) {
    throw new AppError(
      'CLOSING_REVIEW_CONTEXT_LIMIT',
      `the declaration, feasibility and required outputs need ${tokensOf(mandatory)} input tokens; ${input.budgetTokens} remain after the agreement.`,
    );
  }
  const tasks = [
    ...index.tasks.filter((task) => filling.has(task.id)),
    ...index.tasks.filter((task) => !filling.has(task.id)).reverse(),
  ].map((task) => ({
    id: task.id,
    subject: task.subject,
    status: task.status,
    statusReason: task.statusReason ?? null,
    executions: executionsOf(task.id).map(projectExecution),
  }));
  const sections: Array<[string, unknown[]]> = [
    ['checkpoint', index.facts.checkpoint ? [index.facts.checkpoint] : []],
    ['openChallenges', openChallenges],
    ['tasks', tasks],
    ['claims', index.facts.claims],
    ['experiments', index.facts.experiments],
    ['evidence', index.facts.evidence],
    ['reports', index.facts.reports],
  ];
  const packed: Record<string, unknown[]> = {};
  const omitted: Omission[] = [];
  for (const [section, items] of sections) {
    const sent: unknown[] = [];
    for (const item of items) {
      const cost = tokensOf(item) + 1;
      if (cost > remaining) break;
      sent.push(item);
      remaining -= cost;
    }
    packed[section] = sent;
    if (sent.length < items.length)
      omitted.push({ section, sent: sent.length, omitted: items.length - sent.length, reason: 'input budget' });
  }
  const materials = redactSecretsDeep({ ...mandatory, records: packed, omitted }).value;
  const refs = new Set(input.agreement.refs);
  collectRefs(materials, refs);
  return { content: JSON.stringify(materials), refs };
}
