/**
 * What a record can show as figures, derived by main from the record and its signed receipts. Nothing here is written
 * by the model: phases come from receipt verification, image phases from hash matches, values from receipt evidence.
 */
export const EXPERIMENT_PHASES = ['baseline', 'intervention', 'variant', 'rollback', 'restored'] as const;
export type ExperimentPhase = (typeof EXPERIMENT_PHASES)[number];

/** The three measurement phases of an A/B/A experiment. */
export const MEASURED_PHASES = ['baseline', 'variant', 'restored'] as const;
export type MeasuredPhase = (typeof MEASURED_PHASES)[number];

export type ExperimentPhaseState = 'verified' | 'missing' | 'invalid';

export type MeasurementMethod = 'frame_timing' | 'event_durations' | 'counters';
/** The unit a measurement method fixes: frame timing in seconds, event durations in microseconds, counters unitless. */
export type MeasurementUnit = 'seconds' | 'microseconds' | 'count';

export const MEASUREMENT_UNITS: Readonly<Record<MeasurementMethod, MeasurementUnit>> = {
  frame_timing: 'seconds',
  event_durations: 'microseconds',
  counters: 'count',
};

export interface FigureImage {
  uri: string;
  expectedHash: string;
  /** The measured phase whose signed image receipt has these exact bytes; null when no receipt matches. */
  phase: MeasuredPhase | null;
  /** The role the experiment's visualValidation gives this image; a diff image is never measured, only named. */
  visualRole: 'before' | 'after' | 'diff' | null;
}

/** The draw (and counter) a keyed sample belongs to. */
export interface MeasurementKey {
  eventId: number;
  counterId?: number;
}

/** One key's value in each measured phase; null where that phase's receipt has no sample for the key. */
export interface MeasurementRow extends MeasurementKey {
  values: Record<MeasuredPhase, number | null>;
}

/**
 * The three measured phases of one method. Frame timing is a sample set per phase; event durations and counters are
 * keyed per draw (and counter) and aligned by key across the phases, since a variant may add or skip draws.
 */
export type ExperimentMeasurement =
  | { method: 'frame_timing'; unit: MeasurementUnit; samples: Record<MeasuredPhase, number[]> }
  | { method: 'event_durations' | 'counters'; unit: MeasurementUnit; rows: MeasurementRow[] };

export interface ExperimentFigure {
  experimentId: string;
  phases: Record<ExperimentPhase, ExperimentPhaseState>;
  images: FigureImage[];
  /** Present only when the three measurement receipts are verified numeric measurements of one method. */
  measurement?: ExperimentMeasurement;
  /** Session receipts that failed verification while a running experiment's phases were classified. */
  unreadableReceipts: number;
}

export interface EvidenceFigure {
  evidenceId: string;
  images: FigureImage[];
  /** Cited tool results whose image list could not be read; counted, never dropped in silence. */
  unreadableRefs: number;
}

export interface InvestigationFigures {
  experiments: ExperimentFigure[];
  evidence: EvidenceFigure[];
}
