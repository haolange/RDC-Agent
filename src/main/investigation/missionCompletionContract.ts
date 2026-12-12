import {
  type InvestigationMission,
  type InvestigationReport,
  type MissionCheckpoint,
} from '@shared/types/renderdocInvestigation';
import { AppError } from '@shared/errors/appError';
import { type TurnCompletionInput } from '../agent-runtime/agent/TurnCompletionValidator';
import { allowsBudgetPause } from './missionBudgetPause';
import { InvestigationArtifactService, investigationArtifactService } from './InvestigationArtifactService';
import { InvestigationError } from './investigationErrors';
import { hashesEqual } from './investigationHash';
import { assertOptimizerExperimentClose, assertReportContractPresent } from './investigationInvariants';
import { openReportChallenges } from './challengeEligibility';
import { debuggerCompletionGap, verifyIndependentReportReads } from './debuggerCompletion';
import { findPartialInvestigationResults } from './partialInvestigationResults';
import { missingDeliverables } from './missionDeliverables';
import type { InvestigationReadResult } from './investigationArtifactWrite';
import type { CompletionArtifactRef } from '../sessions/run/executionOffer';

export const MISSION_COMPLETION_DENIED = 'MISSION_COMPLETION_DENIED';

export type MissionCompletionDenialReason =
  | 'missing_checkpoint'
  | 'missing_report'
  | 'report_not_ready'
  | 'incomplete_chapters'
  | 'report_not_bound'
  | 'missing_final_answer'
  | 'non_complete_status'
  | 'open_challenge'
  | 'missing_deliverable'
  | 'missing_report_waivers'
  | 'budget_evidence'
  | 'mission_method'
  | 'record_invalid';

export class MissionCompletionError extends AppError {
  readonly reason: MissionCompletionDenialReason;
  readonly details?: Record<string, unknown>;
  constructor(reason: MissionCompletionDenialReason, message: string, details?: Record<string, unknown>) {
    super(MISSION_COMPLETION_DENIED, message);
    this.name = 'MissionCompletionError';
    this.reason = reason;
    this.details = details;
  }
}

export function isMissionCompletionError(error: unknown): error is MissionCompletionError {
  return error instanceof MissionCompletionError;
}

export const MISSION_COMPLETION_STATUS_VALUES = ['verified', 'conclusive', 'complete'] as const;

export function isAllowedMissionCompletionStatus(statusChapter: string): boolean {
  const normalized = statusChapter.trim().toLowerCase();
  return (MISSION_COMPLETION_STATUS_VALUES as readonly string[]).includes(normalized);
}

export function reportStatusForbidsCompleted(statusChapter: string): boolean {
  return !isAllowedMissionCompletionStatus(statusChapter);
}

export interface MissionCompletionInput extends TurnCompletionInput {
  service?: InvestigationArtifactService;
  independentReviews?: readonly (readonly CompletionArtifactRef[])[];
}

type MissionReadinessInput = Omit<MissionCompletionInput, 'finalAnswerText'>;

export interface MissionCompletionReceipt {
  checkpointId: string;
  checkpointArtifactId: string;
  reportArtifactId: string;
  reportContentUri: string;
  reportContentHash: string;
}

function declaredMission(input: MissionReadinessInput): InvestigationMission | null {
  if (input.completionContract === 'final-answer') return null;
  if (input.completionContract === 'investigation-report') {
    if (!input.investigationMission) {
      throw new MissionCompletionError(
        'mission_method',
        'investigation-report requires a declared investigation-mission',
      );
    }
    return input.investigationMission;
  }
  return null;
}

export function enforceMissionTurnCompletion(input: MissionCompletionInput): CompletionArtifactRef | void {
  const mission = declaredMission(input);
  if (!mission) return;
  if (!input.disposition) return;
  if (deliversPartialReport(input)) return asCompletionDenial(() => partialReportRef(input, mission));
  if (input.disposition === 'blocked' || input.disposition === 'cancelled') return;
  if (input.disposition === 'budget_paused') {
    assertBudgetPauseAllowed(input);
    return;
  }
  const report = asCompletionDenial(() => assertMissionTurnCompletion(input));
  return { uri: report.reportContentUri, hash: report.reportContentHash };
}

function assertBudgetPauseAllowed(input: MissionReadinessInput): void {
  if (allowsBudgetPause({ ...input, finalAnswerText: '' }, input.service ?? investigationArtifactService)) return;
  throw new MissionCompletionError(
    'budget_evidence',
    'budget pause requires a current root limit and a referenced current checkpoint with unresolved work.',
  );
}

/**
 * A record that breaks an investigation invariant when it is read back is a reason the mission cannot complete yet,
 * which the model can repair; it is not a failure of the turn.
 */
function asCompletionDenial<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    if (error instanceof InvestigationError)
      throw new MissionCompletionError('record_invalid', error.message, { code: error.code });
    throw error;
  }
}

/** Check the declared report before completion and check it again at the terminal boundary. */
export function enforceMissionTurnReadiness(input: MissionReadinessInput): void {
  const declared = declaredMission(input);
  if (!declared) return;
  if (deliversPartialReport(input)) {
    asCompletionDenial(() => partialReportRef(input, declared));
    return;
  }
  if (input.disposition === 'budget_paused') {
    assertBudgetPauseAllowed(input);
    return;
  }
  if (input.disposition !== 'completed') return;
  asCompletionDenial(() => {
    const { mission, sessionId, service, readyReports } = requireMissionCompletionArtifacts(input);
    const report = requireReferencedReport(input, mission, readyReports);
    assertReportEligible(report, mission, service, sessionId, input.independentReviews, input.verificationTarget);
    assertDeliverablesWritten(input, report, service, sessionId);
  });
}

/** A completed investigation hands over every deliverable its approved plan lists, for the report it delivers. */
function assertDeliverablesWritten(
  input: MissionReadinessInput,
  report: InvestigationReadResult,
  service: InvestigationArtifactService,
  sessionId: string,
): void {
  const gaps = missingDeliverables(input.deliverables ?? [], service, sessionId, report);
  if (!gaps.length) return;
  throw new MissionCompletionError(
    'missing_deliverable',
    `the approved plan lists deliverables this investigation has not written yet: ${gaps.join('; ')}`,
    { deliverables: input.deliverables, reportArtifactId: report.manifest.artifactId },
  );
}

function requireMissionCompletionArtifacts(input: MissionReadinessInput): {
  mission: InvestigationMission;
  sessionId: string;
  service: InvestigationArtifactService;
  checkpoint: InvestigationReadResult;
  readyReports: InvestigationReadResult[];
} {
  const mission = declaredMission(input);
  if (!mission) {
    throw new MissionCompletionError(
      'mission_method',
      `profile ${input.profileId} is not under an investigation-report contract`,
    );
  }
  const sessionId = input.sessionId?.trim();
  if (!sessionId) {
    throw new MissionCompletionError(
      'missing_report',
      'Mission completion requires a session-owned investigation store',
    );
  }
  const service = input.service ?? investigationArtifactService;

  let checkpoint: InvestigationReadResult | null;
  try {
    checkpoint = resolveMissionCheckpoint(service, sessionId, mission);
  } catch (error) {
    if (error instanceof InvestigationError && error.code === 'INVESTIGATION_SESSION_DENIED') {
      checkpoint = null;
    } else {
      throw error;
    }
  }
  if (!checkpoint) {
    throw new MissionCompletionError(
      'missing_checkpoint',
      `${mission} cannot complete without a dereferenceable MissionCheckpoint`,
      { mission },
    );
  }

  let readyReports: InvestigationReadResult[];
  try {
    readyReports = listReadyMissionReports(service, sessionId, mission);
  } catch (error) {
    if (error instanceof InvestigationError && error.code === 'INVESTIGATION_SESSION_DENIED') {
      readyReports = [];
    } else {
      throw error;
    }
  }
  if (readyReports.length < 1) {
    throw new MissionCompletionError(
      'missing_report',
      `${mission} cannot complete without a ready kind=report artifact`,
      { mission },
    );
  }

  return { mission, sessionId, service, checkpoint, readyReports };
}

export function assertMissionTurnCompletion(input: MissionCompletionInput): MissionCompletionReceipt {
  const { mission, sessionId, service, checkpoint, readyReports } = requireMissionCompletionArtifacts(input);
  if (!input.finalAnswerText.trim()) {
    throw new MissionCompletionError('missing_final_answer', 'Mission completion requires a canonical final answer.');
  }
  const report = requireReferencedReport(input, mission, readyReports);
  assertReportEligible(report, mission, service, sessionId, input.independentReviews, input.verificationTarget);
  assertDeliverablesWritten(input, report, service, sessionId);

  return {
    checkpointId: (checkpoint.record as MissionCheckpoint).checkpointId,
    checkpointArtifactId: checkpoint.manifest.artifactId,
    reportArtifactId: report.manifest.artifactId,
    reportContentUri: report.contentUri,
    reportContentHash: report.contentHash,
  };
}

function deliversPartialReport(input: MissionReadinessInput): boolean {
  return (
    input.disposition === 'partial' ||
    (input.disposition === 'blocked' && Boolean(input.userOverride?.waivedChecks?.length))
  );
}

function assertReportWaivers(
  report: InvestigationReadResult,
  override: NonNullable<MissionReadinessInput['userOverride']>,
): void {
  const reportWaivers = (report.record as InvestigationReport).waivedChecks ?? [];
  const recorded = new Set(
    reportWaivers.filter(({ userMessageId }) => userMessageId === override.userMessageId).map(({ check }) => check),
  );
  const checks = override.waivedChecks?.length ? override.waivedChecks : reportWaivers.map(({ check }) => check);
  const missing = checks.filter((check) => !recorded.has(check));
  if (missing.length) {
    throw new MissionCompletionError(
      'missing_report_waivers',
      `The report being delivered lacks waivedChecks from the authorizing user message for: ${missing.join(', ')}. Use investigation_write with kind "report". Add record.waivedChecks entries with the exact check, reason and userMessageId "${override.userMessageId}". Cite the returned contentUri and contentHash.`,
    );
  }
}

function partialReportRef(input: MissionReadinessInput, mission: InvestigationMission): CompletionArtifactRef | void {
  if (!input.sessionId || (input.investigationStartedAt === undefined && !input.evidenceRefs?.length)) return;
  const results = findPartialInvestigationResults(
    input.service ?? investigationArtifactService,
    input.sessionId,
    mission,
    input,
  );
  if (!results && !input.userOverride?.waivedChecks?.length) return;
  if (!results?.length)
    throw new MissionCompletionError(
      'missing_report',
      'This investigation has findings. Use investigation_write to save a draft report of the findings and unresolved work; with one draft report the declaration binds it, with several cite the one this turn delivers in turn_complete.evidenceRefs.',
    );
  const report = requireReferencedReport(input, mission, results, 'draft');
  if (input.userOverride) assertReportWaivers(report, input.userOverride);
  return { uri: report.contentUri, hash: report.contentHash };
}

function requireReferencedReport(
  input: MissionReadinessInput,
  mission: InvestigationMission,
  reports: InvestigationReadResult[],
  status: 'ready' | 'draft' = 'ready',
): InvestigationReadResult {
  const referenced = reports.filter((report) =>
    (input.evidenceRefs ?? []).some(
      (ref) => ref.uri === report.contentUri && hashesEqual(ref.hash, report.contentHash),
    ),
  );
  const report = referenced.at(-1);
  if (report) return report;
  // A declaration that cites no investigation record leaves nothing to choose when one current report of the needed
  // status exists: it binds that report. A citation that names another record or version is the model's and stays
  // refused below.
  const citesRecord = (input.evidenceRefs ?? []).some((ref) => ref.uri.startsWith('session://investigation/'));
  if (!citesRecord && reports.length === 1 && reports[0]!.manifest.status === status) return reports[0]!;
  const reportRefs = reports.map((entry) => `${entry.contentUri} ${entry.contentHash}`);
  throw new MissionCompletionError(
    'report_not_bound',
    `${reports.length} current ${status} reports exist; name the one this turn delivers in turn_complete evidenceRefs by its URI and contentHash: ${reportRefs.join('; ')}`,
    {
      mission,
      reportArtifactIds: reports.map((entry) => entry.manifest.artifactId),
      reportRefs: reports.map((entry) => ({ uri: entry.contentUri, hash: entry.contentHash })),
    },
  );
}

function assertReportEligible(
  report: InvestigationReadResult,
  mission: InvestigationMission,
  service: InvestigationArtifactService,
  sessionId: string,
  independentReviews: MissionCompletionInput['independentReviews'],
  verificationTarget: MissionCompletionInput['verificationTarget'],
): void {
  if (report.manifest.status !== 'ready' || report.manifest.kind !== 'report') {
    throw new MissionCompletionError('report_not_ready', 'report must be kind=report and status=ready', {
      artifactId: report.manifest.artifactId,
      status: report.manifest.status,
    });
  }

  const body = report.record as InvestigationReport;
  try {
    assertReportContractPresent(body, service.createLookup(sessionId), { mission });
  } catch (error) {
    if (
      !(error instanceof InvestigationError) ||
      (error.code !== 'INVESTIGATION_INVARIANT_VIOLATION' && error.code !== 'INVESTIGATION_REF_UNRESOLVED')
    ) {
      throw error;
    }
    throw new MissionCompletionError(
      'incomplete_chapters',
      `ready report is missing required chapters: ${error.message}`,
      { artifactId: report.manifest.artifactId },
    );
  }

  const statusChapter = body.reportContract?.status ?? '';
  if (reportStatusForbidsCompleted(statusChapter)) {
    throw new MissionCompletionError(
      'non_complete_status',
      `report.status must be one of ${MISSION_COMPLETION_STATUS_VALUES.join('|')}; ${statusChapter || '(empty)'} cannot complete (artifact ${report.manifest.artifactId})`,
      { status: statusChapter, artifactId: report.manifest.artifactId },
    );
  }

  assertMissionMethodSurface(mission, body, service, sessionId);
  const gap =
    mission === 'debugger'
      ? debuggerCompletionGap(body, service, sessionId, independentReviews ?? [], verificationTarget)
      : verifyIndependentReportReads(body, service, sessionId, independentReviews ?? []);
  if (gap) throw new MissionCompletionError('mission_method', gap);
  const openChallenges = openReportChallenges(service, sessionId, body);
  if (openChallenges.length) {
    throw new MissionCompletionError(
      'open_challenge',
      `report ${report.manifest.artifactId} has unresolved relevant Challenges: ${openChallenges.join(', ')}`,
      { openChallenges },
    );
  }
}

function resolveMissionCheckpoint(
  service: InvestigationArtifactService,
  sessionId: string,
  mission: InvestigationMission,
): InvestigationReadResult | null {
  const entries = service.list(sessionId, { kind: 'checkpoint' });
  const resolved: InvestigationReadResult[] = [];
  for (const entry of entries) {
    if (entry.status !== 'ready' && entry.status !== 'draft') continue;
    try {
      const result = service.readRecord(sessionId, entry.artifactId);
      if (result.manifest.status !== 'ready' && result.manifest.status !== 'draft') continue;
      if (result.manifest.mission !== mission) continue;
      const record = result.record as MissionCheckpoint;
      if (!record.checkpointId.trim()) continue;
      resolved.push(result);
    } catch (error) {
      if (error instanceof InvestigationError && error.code === 'INVESTIGATION_NOT_FOUND') continue;
      throw error;
    }
  }
  return resolved.at(-1) ?? null;
}

function listReadyMissionReports(
  service: InvestigationArtifactService,
  sessionId: string,
  mission: InvestigationMission,
): InvestigationReadResult[] {
  const entries = service.list(sessionId, { kind: 'report', status: 'ready' });
  const resolved: InvestigationReadResult[] = [];
  for (const entry of entries) {
    const result = service.readRecord(sessionId, entry.artifactId);
    if (result.manifest.mission !== mission) continue;
    if (result.manifest.kind !== 'report' || result.manifest.status !== 'ready') continue;
    resolved.push(result);
  }
  return resolved;
}

function assertMissionMethodSurface(
  mission: InvestigationMission,
  report: InvestigationReport,
  service: InvestigationArtifactService,
  sessionId: string,
): void {
  for (const id of report.experimentIds) {
    const experiment = service.createLookup(sessionId).getExperiment(id);
    if (experiment) service.assertExecutionEvidence(sessionId, experiment);
  }
  if (mission === 'optimizer') {
    if (report.experimentIds.length < 1) {
      throw new MissionCompletionError(
        'mission_method',
        'Optimizer completion requires a falsifiable A-B-A experiment with rollback',
      );
    }
    const lookup = service.createLookup(sessionId);
    for (const experimentId of report.experimentIds) {
      const experiment = lookup.getExperiment(experimentId);
      if (!experiment) {
        throw new MissionCompletionError(
          'mission_method',
          `Optimizer experiment ${experimentId} is not dereferenceable`,
          { experimentId },
        );
      }
      try {
        assertOptimizerExperimentClose(experiment, 'optimizer');
      } catch (error) {
        throw new MissionCompletionError('mission_method', error instanceof Error ? error.message : String(error), {
          experimentId,
        });
      }
    }
  }
}
