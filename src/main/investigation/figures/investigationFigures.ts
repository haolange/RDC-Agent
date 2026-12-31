import {
  MEASURED_PHASES,
  type ExperimentFigure,
  type ExperimentMeasurement,
  type InvestigationFigures,
  type MeasuredPhase,
  type MeasurementRow,
} from '@shared/types/investigationFigures';
import { experimentPhaseReceipts, type ExperimentPhaseReceipts } from './experimentPhases';
import { evidenceFigure, evidenceImageRefs, experimentImages } from './figureImages';
import { parseMeasurement } from './measurementSeries';
import type {
  EvidenceRecord,
  ExperimentRecord,
  InvestigationArtifactKind,
  InvestigationRecord,
  EvidencePack,
  ResolvedInvestigationReport,
} from '@shared/types/renderdocInvestigation';
import type { GpuExecutionReceipts, ReceiptListing } from '../../gpu-tool/GpuExecutionReceipts';
import type { SessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';

export interface FigureSources {
  resolver: SessionArtifactResolver;
  receipts: GpuExecutionReceipts;
  /** The session's current Evidence, for the records an experiment owns through `experimentId`. */
  currentEvidence(): readonly EvidenceRecord[];
}

/**
 * The figures a record can show, computed per read from the record and its signed receipts. Report reads cover the
 * report's resolved experiments and evidence; a single Experiment, Evidence or EvidencePack covers itself. Other kinds
 * have no figures.
 */
export function figuresForRecord(
  sources: FigureSources,
  sessionId: string,
  kind: InvestigationArtifactKind,
  record: InvestigationRecord,
  resolvedReport?: ResolvedInvestigationReport,
): InvestigationFigures | undefined {
  const scope = figureScope(kind, record, resolvedReport);
  return scope ? figuresOf(sources, sessionId, scope) : undefined;
}

/** The figures of a set of experiments and evidence, such as a report's resolved closure. */
export function figuresOf(
  sources: FigureSources,
  sessionId: string,
  scope: { experiments: readonly ExperimentRecord[]; evidence: readonly EvidenceRecord[] },
): InvestigationFigures {
  let listing: readonly ReceiptListing[] | undefined;
  const listOnce = () => (listing ??= sources.receipts.listEach(sessionId));
  let evidence: readonly EvidenceRecord[] | undefined;
  const currentEvidence = () => (evidence ??= sources.currentEvidence());
  return {
    experiments: scope.experiments.map((experiment) =>
      experimentFigure(sources, sessionId, experiment, listOnce, currentEvidence),
    ),
    evidence: scope.evidence.map((item) => evidenceFigure(sources.resolver, sessionId, item)),
  };
}

function figureScope(
  kind: InvestigationArtifactKind,
  record: InvestigationRecord,
  resolvedReport: ResolvedInvestigationReport | undefined,
): { experiments: readonly ExperimentRecord[]; evidence: readonly EvidenceRecord[] } | null {
  if (kind === 'report' && resolvedReport)
    return { experiments: resolvedReport.experiments, evidence: resolvedReport.evidence };
  if (kind === 'experiment') return { experiments: [record as ExperimentRecord], evidence: [] };
  if (kind === 'evidence') return { experiments: [], evidence: [record as EvidenceRecord] };
  if (kind === 'evidence_pack') return { experiments: [], evidence: (record as EvidencePack).items };
  return null;
}

function experimentFigure(
  sources: FigureSources,
  sessionId: string,
  experiment: ExperimentRecord,
  listing: () => readonly ReceiptListing[],
  currentEvidence: () => readonly EvidenceRecord[],
): ExperimentFigure {
  const phases = experimentPhaseReceipts(sources.receipts, sessionId, experiment, listing);
  const measuredImages = new Map<string, MeasuredPhase>();
  for (const phase of MEASURED_PHASES) {
    const receipt = phases.receipts[phase];
    const parsed = receipt ? parseMeasurement(receipt) : null;
    if (parsed?.method === 'image' && !measuredImages.has(parsed.sha256)) measuredImages.set(parsed.sha256, phase);
  }
  const verifyIds = new Set(experiment.rollback.verifyEvidenceIds);
  const owned = currentEvidence().filter(
    (item) => verifyIds.has(item.evidenceId) || item.experimentId === experiment.experimentId,
  );
  const ownedImages = owned.flatMap((item) => evidenceImageRefs(sources.resolver, sessionId, item).images);
  const measurement = numericMeasurement(phases);
  return {
    experimentId: experiment.experimentId,
    phases: phases.states,
    images: experimentImages(experiment, ownedImages, measuredImages),
    ...(measurement ? { measurement } : {}),
    unreadableReceipts: phases.unreadableReceipts,
  };
}

type NumericMeasurement = Exclude<NonNullable<ReturnType<typeof parseMeasurement>>, { method: 'image' }>;

const keyOf = (eventId: number, metricId: string | undefined) => `${eventId}:${metricId ?? ''}`;

/** The keyed samples of the three phases aligned by draw (and metric), in draw order; a key a phase lacks is null. */
function alignedRows(phases: Record<MeasuredPhase, NumericMeasurement>): MeasurementRow[] {
  const rows = new Map<string, MeasurementRow>();
  for (const phase of MEASURED_PHASES) {
    const { keys = [], values } = phases[phase];
    keys.forEach((key, index) => {
      const id = keyOf(key.eventId, key.metricId);
      const row = rows.get(id) ?? { ...key, values: { baseline: null, variant: null, restored: null } };
      row.values[phase] = values[index] ?? null;
      rows.set(id, row);
    });
  }
  return [...rows.values()].sort((a, b) => a.eventId - b.eventId || (a.metricId ?? '').localeCompare(b.metricId ?? ''));
}

/** Baseline, variant and restore as one measurement, when all three are verified samples of one numeric method. */
function numericMeasurement(phases: ExperimentPhaseReceipts): ExperimentMeasurement | undefined {
  const parsed = MEASURED_PHASES.map((phase) => {
    const receipt = phases.receipts[phase];
    return receipt ? parseMeasurement(receipt) : null;
  });
  const [baseline, variant, restored] = parsed;
  if (!baseline || !variant || !restored) return undefined;
  if (baseline.method === 'image' || variant.method === 'image' || restored.method === 'image') return undefined;
  if (baseline.method !== variant.method || baseline.method !== restored.method) return undefined;
  if (baseline.method === 'frame_timing') {
    return {
      method: 'frame_timing',
      unit: baseline.unit,
      samples: { baseline: baseline.values, variant: variant.values, restored: restored.values },
    };
  }
  return { method: baseline.method, unit: baseline.unit, rows: alignedRows({ baseline, variant, restored }) };
}
