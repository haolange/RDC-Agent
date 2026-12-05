import {
  EXPERIMENT_PHASES,
  type ExperimentMeasurement,
  type ExperimentPhase,
} from '@shared/types/investigationFigures';
import { sampleStat } from '@shared/utils/sampleStats';
import { change, code, field, heading, measured, table } from './developerReportMarkdown';
import { imageLabel, type ImageAssets } from './developerReportAssets';
import type { DeveloperReportText } from './developerReportText';
import type { DeveloperReportInput } from './developerReportTypes';
import type { ExperimentFigure } from '@shared/types/investigationFigures';
import type { ClaimRecord, ExperimentRecord } from '@shared/types/renderdocInvestigation';

type TextKey = Parameters<DeveloperReportText>[0];

const PHASE_LABELS: Record<ExperimentPhase, TextKey> = {
  baseline: 'phaseBaseline',
  intervention: 'phaseIntervention',
  variant: 'phaseVariant',
  rollback: 'phaseRollback',
  restored: 'phaseRestored',
};
const STATE_LABELS: Record<ExperimentFigure['phases'][ExperimentPhase], TextKey> = {
  verified: 'stateVerified',
  missing: 'stateMissing',
  invalid: 'stateInvalid',
};
const METHOD_LABELS: Record<ExperimentMeasurement['method'], TextKey> = {
  frame_timing: 'methodFrameTiming',
  event_durations: 'methodEventDurations',
  counters: 'methodCounters',
};

export const methodLabel = (t: DeveloperReportText, measurement: ExperimentMeasurement): string =>
  t(METHOD_LABELS[measurement.method]);

function receiptsTable(t: DeveloperReportText, figure: ExperimentFigure): string {
  const rows = EXPERIMENT_PHASES.map((phase) => [t(PHASE_LABELS[phase]), t(STATE_LABELS[figure.phases[phase]])]);
  const note = figure.unreadableReceipts ? `\n\n${t('unreadableReceipts', { count: figure.unreadableReceipts })}` : '';
  return `${heading(4, t('receipts'))}\n\n${table([t('step'), t('state')], rows)}${note}`;
}

function measurementTable(t: DeveloperReportText, measurement: ExperimentMeasurement): string {
  const title = `${heading(4, `${t('measurement')}: ${methodLabel(t, measurement)}`)}\n\n`;
  const { unit } = measurement;
  if (measurement.method === 'frame_timing') {
    const rows = (['baseline', 'variant', 'restored'] as const).map((phase) => {
      const samples = measurement.samples[phase];
      return [
        t(PHASE_LABELS[phase]),
        String(samples.length),
        measured(sampleStat(samples, 'median'), unit),
        measured(sampleStat(samples, 'min'), unit),
        measured(sampleStat(samples, 'max'), unit),
      ];
    });
    return title + table([t('phase'), t('samples'), t('median'), t('min'), t('max')], rows);
  }
  const counters = measurement.method === 'counters';
  const rows = measurement.rows.map((row) => [
    String(row.eventId),
    ...(counters ? [String(row.counterId ?? '—')] : []),
    measured(row.values.baseline, unit),
    measured(row.values.variant, unit),
    measured(row.values.restored, unit),
    change(row.values.baseline, row.values.variant),
  ]);
  const headers = [
    t('draw'),
    ...(counters ? [t('counter')] : []),
    t('phaseBaseline'),
    t('phaseVariant'),
    t('phaseRestored'),
    t('change'),
  ];
  return title + table(headers, rows);
}

function experimentItem(
  t: DeveloperReportText,
  assets: ImageAssets,
  experiment: ExperimentRecord,
  figure: ExperimentFigure | undefined,
): string {
  const { protocol } = experiment;
  const fields = [
    field(t('hypothesis'), code(experiment.hypothesisClaimId)),
    field(t('status'), code(experiment.status)),
    field(
      t('protocol'),
      `${code(protocol.kind)}, warmup ${protocol.warmup}, noise threshold ${protocol.noiseThreshold}`,
    ),
    field(t('changedVariables'), experiment.changedVariables.map(code).join(', ') || '—'),
    field(t('controlledVariables'), experiment.controlledVariables.map(code).join(', ') || '—'),
    ...(experiment.result
      ? [
          field(t('result'), experiment.result.summary),
          field(t('accepted'), t(experiment.result.accepted ? 'yes' : 'no')),
        ]
      : []),
  ];
  const images = figure?.images.length
    ? `${heading(4, t('images'))}\n\n${figure.images.map((image) => assets.embed(image, imageLabel(t, image))).join('\n\n')}`
    : '';
  return [
    heading(3, `${experiment.experimentId}: ${experiment.intervention.type}`),
    fields.join('\n'),
    figure ? receiptsTable(t, figure) : '',
    figure?.measurement ? measurementTable(t, figure.measurement) : '',
    images,
  ]
    .filter(Boolean)
    .join('\n\n');
}

const figureOf = (input: DeveloperReportInput, experimentId: string) =>
  input.figures.experiments.find((entry) => entry.experimentId === experimentId);

export function experimentsChapter(input: DeveloperReportInput, t: DeveloperReportText, assets: ImageAssets): string {
  const missing = input.resolved.missing.experiments;
  const parts = [
    ...input.resolved.experiments.map((experiment) =>
      experimentItem(t, assets, experiment, figureOf(input, experiment.experimentId)),
    ),
    missing ? t('missingExperiments', { count: missing }) : '',
  ].filter(Boolean);
  return `${heading(2, t('experiments'))}\n\n${parts.length ? parts.join('\n\n') : t('notRecorded')}`;
}

/** Baseline and variant as one comparable pair: frame-time medians, or event durations summed over draws both sampled. */
function headlinePair(measurement: ExperimentMeasurement): { baseline: number | null; variant: number | null } | null {
  if (measurement.method === 'frame_timing')
    return {
      baseline: sampleStat(measurement.samples.baseline, 'median'),
      variant: sampleStat(measurement.samples.variant, 'median'),
    };
  if (measurement.method === 'counters') return null;
  const both = measurement.rows.flatMap(({ values: { baseline, variant } }) =>
    baseline !== null && variant !== null ? [{ baseline, variant }] : [],
  );
  if (!both.length) return null;
  return {
    baseline: sampleStat(
      both.map((pair) => pair.baseline),
      'sum',
    ),
    variant: sampleStat(
      both.map((pair) => pair.variant),
      'sum',
    ),
  };
}

function missionTable(t: DeveloperReportText, title: string, headers: string[], rows: string[][]): string {
  return `${heading(2, title)}\n\n${rows.length ? table(headers, rows) : t('notRecorded')}`;
}

function debuggerChapter(input: DeveloperReportInput, t: DeveloperReportText): string {
  const accepted = (claim: ClaimRecord): string => {
    const experiment = input.resolved.experiments.find((entry) => entry.experimentId === claim.experimentId);
    if (!experiment) return claim.experimentId ? code(claim.experimentId) : '—';
    const verdict = experiment.result ? t(experiment.result.accepted ? 'yes' : 'no') : '—';
    return `${code(experiment.experimentId)} · ${t('accepted')}: ${verdict}`;
  };
  const rows = input.resolved.claims.flatMap((claim) =>
    claim.rootCause
      ? [
          [
            code(claim.claimId),
            claim.rootCause.faultLocation,
            claim.rootCause.failureMechanism,
            claim.rootCause.counterfactualEvidence,
            accepted(claim),
          ],
        ]
      : [],
  );
  return missionTable(
    t,
    t('missionDebugger'),
    [t('claim'), t('faultLocation'), t('failureMechanism'), t('counterfactualEvidence'), t('experiments')],
    rows,
  );
}

function analyzerChapter(input: DeveloperReportInput, t: DeveloperReportText): string {
  const rows = input.resolved.claims
    .filter((claim) => claim.claimKind === 'derived_structure' || claim.claimKind === 'semantic_inference')
    .map((claim) => [code(claim.claimId), code(claim.claimKind), code(claim.verification), claim.statement]);
  return missionTable(t, t('missionAnalyzer'), [t('claim'), t('claimKind'), t('verification'), t('statement')], rows);
}

function optimizerChapter(input: DeveloperReportInput, t: DeveloperReportText): string {
  const rows = input.resolved.experiments.flatMap((experiment) => {
    const measurement = figureOf(input, experiment.experimentId)?.measurement;
    if (!measurement) return [];
    const pair = headlinePair(measurement);
    const accepted = experiment.result ? t(experiment.result.accepted ? 'yes' : 'no') : '—';
    return [
      [
        code(experiment.experimentId),
        methodLabel(t, measurement),
        pair ? measured(pair.baseline, measurement.unit) : '—',
        pair ? measured(pair.variant, measurement.unit) : '—',
        pair ? change(pair.baseline, pair.variant) : '—',
        accepted,
      ],
    ];
  });
  const table = missionTable(
    t,
    t('missionOptimizer'),
    [t('experiments'), t('method'), t('phaseBaseline'), t('phaseVariant'), t('change'), t('accepted')],
    rows,
  );
  const recommendations = input.resolved.claims
    .filter((claim) => claim.claimKind === 'optimization_recommendation')
    .map((claim) => `- ${code(claim.claimId)} ${claim.statement}`);
  return recommendations.length ? `${table}\n\n${recommendations.join('\n')}` : table;
}

/** The chapter each Mission adds: Debugger's root causes, Analyzer's structure, Optimizer's measured impact. */
export function missionChapter(input: DeveloperReportInput, t: DeveloperReportText): string {
  switch (input.report.record.mission) {
    case 'debugger':
      return debuggerChapter(input, t);
    case 'analyzer':
      return analyzerChapter(input, t);
    case 'optimizer':
      return optimizerChapter(input, t);
  }
}
