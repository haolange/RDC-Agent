import { sampleStat } from '@shared/utils/sampleStats';
import type {
  ExperimentFigure,
  ExperimentMeasurement,
  FigureImage,
  MeasuredPhase,
  MeasurementRow,
} from '@shared/types/investigationFigures';
import type { ExperimentStatus } from '@shared/types/renderdocInvestigation';
import type { ChartDatum, ChartSeries } from '../../ui/charts/chartTypes';

/** The images of one experiment sorted into the comparison they make; anything unpaired goes to the gallery. */
export interface ExperimentImageSet {
  before?: FigureImage;
  after?: FigureImage;
  diff?: FigureImage;
  restored?: FigureImage;
  rest: FigureImage[];
}

const pick = (images: readonly FigureImage[], taken: Set<FigureImage>, match: (image: FigureImage) => boolean) => {
  const found = images.find((image) => !taken.has(image) && match(image));
  if (found) taken.add(found);
  return found;
};

/**
 * Before and after are the images the experiment named, else the signed baseline and variant renders; the diff is
 * only ever the named one; restored is the signed restore render. A pair needs both sides, or every image is gallery.
 */
export function experimentImageSet(images: readonly FigureImage[]): ExperimentImageSet {
  const taken = new Set<FigureImage>();
  const before =
    pick(images, taken, (image) => image.visualRole === 'before') ??
    pick(images, taken, (image) => image.phase === 'baseline');
  const after =
    pick(images, taken, (image) => image.visualRole === 'after') ??
    pick(images, taken, (image) => image.phase === 'variant');
  if (!before || !after) return { rest: [...images] };
  const diff = pick(images, taken, (image) => image.visualRole === 'diff');
  const restored = pick(images, taken, (image) => image.phase === 'restored');
  return { before, after, diff, restored, rest: images.filter((image) => !taken.has(image)) };
}

export type ExperimentProgress = 'running' | 'complete' | 'incomplete';

/** An experiment still designed or running fills its steps as it goes; a closed one is incomplete with any step short. */
export function experimentProgress(status: ExperimentStatus, phases: ExperimentFigure['phases']): ExperimentProgress {
  if (status === 'designed' || status === 'running') return 'running';
  return Object.values(phases).every((state) => state === 'verified') ? 'complete' : 'incomplete';
}

/** Whether a figure has anything to draw beyond its step strip. */
export const figureHasContent = (figure: ExperimentFigure) => figure.images.length > 0 || Boolean(figure.measurement);

export const PHASE_TONES = { baseline: 'baseline', variant: 'variant', restored: 'restored' } as const;
const PHASE_ORDER: readonly MeasuredPhase[] = ['baseline', 'variant', 'restored'];

export interface MeasurementChartLabels {
  phase: (phase: MeasuredPhase) => string;
  frameTiming: string;
  event: (eventId: number) => string;
  counter: (eventId: number, counterId: number) => string;
}

export interface MeasurementChart {
  categories: string[];
  series: ChartSeries[];
  /** Every recorded value, for the shared display unit. */
  values: number[];
  /** Keyed measurements draw their largest rows; the table lists all of them. */
  plotted: number;
}

export const MEASUREMENT_PLOT_LIMIT = 8;

const frameTimingDatum = (samples: readonly number[]): ChartDatum | null => {
  const median = sampleStat(samples, 'median');
  const low = sampleStat(samples, 'min');
  const high = sampleStat(samples, 'max');
  return median === null || low === null || high === null ? null : { value: median, low, high };
};

const rowPeak = (row: MeasurementRow) =>
  Math.max(...PHASE_ORDER.map((phase) => Math.abs(row.values[phase] ?? Number.NEGATIVE_INFINITY)));

/**
 * The bars of a measurement: frame timing as one group, each step's median with its fastest-to-slowest whisker;
 * keyed measurements as one group per draw (and counter), largest first, a value a step did not sample left empty.
 */
export function measurementChart(measurement: ExperimentMeasurement, labels: MeasurementChartLabels): MeasurementChart {
  if (measurement.method === 'frame_timing') {
    const { samples } = measurement;
    return {
      categories: [labels.frameTiming],
      series: PHASE_ORDER.map((phase) => ({
        id: phase,
        label: labels.phase(phase),
        tone: PHASE_TONES[phase],
        values: [frameTimingDatum(samples[phase])],
      })),
      values: PHASE_ORDER.flatMap((phase) => samples[phase]),
      plotted: 1,
    };
  }
  const rows = [...measurement.rows].sort((a, b) => rowPeak(b) - rowPeak(a));
  return {
    categories: rows.map((row) =>
      row.counterId === undefined ? labels.event(row.eventId) : labels.counter(row.eventId, row.counterId),
    ),
    series: PHASE_ORDER.map((phase) => ({
      id: phase,
      label: labels.phase(phase),
      tone: PHASE_TONES[phase],
      values: rows.map((row) => {
        const value = row.values[phase];
        return value === null ? null : { value };
      }),
    })),
    values: rows.flatMap((row) => PHASE_ORDER.flatMap((phase) => row.values[phase] ?? [])),
    plotted: Math.min(rows.length, MEASUREMENT_PLOT_LIMIT),
  };
}
