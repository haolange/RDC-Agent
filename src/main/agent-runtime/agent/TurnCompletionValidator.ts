import type { CompletionArtifactRef } from '../../sessions/run/executionOffer';

export type CompletionDisposition = 'completed' | 'partial' | 'blocked' | 'cancelled' | 'budget_paused';

export interface TurnCompletionInput {
  profileId: string;
  /** Frozen profile contract. Omitted means this turn is not an investigation report. */
  completionContract?: 'final-answer' | 'investigation-report';
  /** Mission declared by a preloaded skill when the contract is investigation-report. */
  investigationMission?: 'debugger' | 'analyzer' | 'optimizer';
  /** The approved investigation's start, or this turn's start for a direct Mission evaluation. */
  investigationStartedAt?: number;
  sessionId?: string | null;
  finalAnswerText: string;
  disposition?: CompletionDisposition;
  evidenceRefs?: readonly CompletionArtifactRef[];
  /** Host-observed limits in this turn; never populated from model arguments. */
  budgetEvidence?:
    | { kind: 'provider-turns'; remaining: number; limit: number }
    | { kind: 'tool-calls'; consumed: number; limit: number };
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
}
