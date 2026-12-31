import { EXPERIMENT_PHASES, type ExperimentPhase, type ExperimentPhaseState } from '@shared/types/investigationFigures';
import type { ExperimentRecord } from '@shared/types/renderdocInvestigation';
import type { GpuExecutionReceipt, GpuExecutionReceipts, ReceiptListing } from '../../gpu-tool/GpuExecutionReceipts';

export interface ExperimentPhaseReceipts {
  states: Record<ExperimentPhase, ExperimentPhaseState>;
  /** The verified receipt behind each `verified` phase. */
  receipts: Partial<Record<ExperimentPhase, GpuExecutionReceipt>>;
  /** Session receipts that could not be verified while classifying a running experiment; they may belong to it. */
  unreadableReceipts: number;
}

const PHASE_KIND: Readonly<Record<ExperimentPhase, GpuExecutionReceipt['evidence']['kind']>> = {
  baseline: 'measurement',
  intervention: 'intervention',
  variant: 'measurement',
  rollback: 'rollback',
  restored: 'measurement',
};

const allMissing = (): Record<ExperimentPhase, ExperimentPhaseState> =>
  Object.fromEntries(EXPERIMENT_PHASES.map((phase) => [phase, 'missing'])) as Record<
    ExperimentPhase,
    ExperimentPhaseState
  >;

/**
 * Each phase's state, read from the experiment's own executionEvidence when it cites receipts: a receipt that cannot be
 * read, fails its signature or names another experiment or phase kind is `invalid`, never a thrown read failure. A
 * running experiment cites none yet, so its phases come from the session's signed calls for it in execution order.
 */
export function experimentPhaseReceipts(
  store: GpuExecutionReceipts,
  sessionId: string,
  experiment: ExperimentRecord,
  listing: () => readonly ReceiptListing[],
): ExperimentPhaseReceipts {
  const refs = experiment.executionEvidence;
  if (!refs) return classifyRunning(experiment.experimentId, listing());
  const states = allMissing();
  const receipts: ExperimentPhaseReceipts['receipts'] = {};
  for (const phase of EXPERIMENT_PHASES) {
    try {
      const receipt = store.read(sessionId, refs[phase]);
      const matches = receipt.experimentId === experiment.experimentId && receipt.evidence.kind === PHASE_KIND[phase];
      states[phase] = matches ? 'verified' : 'invalid';
      if (matches) receipts[phase] = receipt;
    } catch {
      states[phase] = 'invalid';
    }
  }
  return { states, receipts, unreadableReceipts: 0 };
}

/** Measurements before the intervention are the baseline, between intervention and rollback the variant, after it the restore. */
function classifyRunning(experimentId: string, listing: readonly ReceiptListing[]): ExperimentPhaseReceipts {
  const states = allMissing();
  const receipts: ExperimentPhaseReceipts['receipts'] = {};
  const ordered = listing
    .flatMap((entry) => ('receipt' in entry && entry.receipt.experimentId === experimentId ? [entry.receipt] : []))
    .sort((a, b) => a.startedAt - b.startedAt || a.completedAt - b.completedAt);
  for (const receipt of ordered) {
    const kind = receipt.evidence.kind;
    const phase: ExperimentPhase =
      kind === 'intervention'
        ? 'intervention'
        : kind === 'rollback'
          ? 'rollback'
          : receipts.rollback
            ? 'restored'
            : receipts.intervention
              ? 'variant'
              : 'baseline';
    if (phase === 'restored' && receipts.restored) continue;
    receipts[phase] = receipt;
    states[phase] = 'verified';
  }
  return { states, receipts, unreadableReceipts: listing.filter((entry) => 'error' in entry).length };
}
