import type { CaptureRestoreFailureEntry } from '../orchestration/ApprovedCaptureController';
import type { CompletionArtifactRef } from '../../sessions/run/executionOffer';
import type { TurnBudgetEvidence } from '../../runtime/completionBudgetEvidence';
import type { InvestigationDeliverable, InvestigationVerificationTarget } from '@shared/types/renderdocInvestigation';

export type CompletionDisposition = 'completed' | 'partial' | 'blocked' | 'cancelled' | 'budget_paused';

export interface TurnCompletionInput {
  profileId: string;
  /** Frozen profile contract. Omitted means this turn is not an investigation report. */
  completionContract?: 'final-answer' | 'investigation-report';
  /** Mission declared by a preloaded skill when the contract is investigation-report. */
  investigationMission?: 'debugger' | 'analyzer' | 'optimizer';
  /** Verification scope frozen in an approved plan, when an investigation overrides its mission default. */
  verificationTarget?: InvestigationVerificationTarget;
  /** Deliverables frozen in an approved plan; a completed investigation hands over each for the report it delivers. */
  deliverables?: readonly InvestigationDeliverable[];
  /** The profile whose completed reviews count as independent, as the approved plan's contract froze it. */
  independentReviewProfileId?: string;
  /** The approved investigation's start, or this turn's start for a direct Mission evaluation. */
  investigationStartedAt?: number;
  sessionId?: string | null;
  finalAnswerText: string;
  disposition?: CompletionDisposition;
  evidenceRefs?: readonly CompletionArtifactRef[];
  /** Host-verified user message and the checks waived in the delivered report. */
  userOverride?: { userMessageId: string; waivedChecks?: readonly string[] };
  /** Host-observed limits in this turn; never populated from model arguments. */
  budgetEvidence?: TurnBudgetEvidence;
}
export type TurnCompletionValidator = (
  input: TurnCompletionInput,
) => CompletionArtifactRef | void | Promise<CompletionArtifactRef | void>;
export type TurnCompletionReadinessValidator = (
  input: Omit<TurnCompletionInput, 'finalAnswerText'>,
) => void | Promise<void>;

/** Main-only receipt of the owning Agent turn's successful contract validation. */
export interface TurnCompletionReceipt {
  turnId: string;
  runtimePlanFingerprint: string;
  initialRuntimePlanFingerprint?: string;
  runtimeEpochs?: import('../tasks/taskExecutionSchemas').TaskRuntimeEpoch[];
  finalAnswerText: string;
  deliveredReport?: CompletionArtifactRef;
  captureRestoreFailures?: CaptureRestoreFailureEntry[];
}
