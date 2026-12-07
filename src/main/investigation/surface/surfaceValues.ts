import { TIME_FORMATS, type ResolvedValue, type ValueFormat } from '@shared/types/presentationBlocks';
import { sampleStat } from '@shared/utils/sampleStats';
import { parseSessionArtifactUri } from '../../sessions/artifacts/sessionArtifactContract';
import { closureEvidence, closureExperiment } from './bindingClosure';
import { BindingError, selectPointer, toolResultDocument } from './evidencePointer';
import type { ExperimentMeasurement, MeasurementUnit } from '@shared/types/investigationFigures';
import type {
  MeasurementValueSource,
  ResultPointer,
  ToolOutputPointer,
  ValueExpr,
  ValueSource,
} from '@shared/types/surfaceSpec';
import type { BindingClosure } from './bindingClosure';

const SECONDS_PER: Readonly<Record<string, number>> = { seconds: 1, milliseconds: 1e-3, microseconds: 1e-6 };

export const UNIT_FORMATS: Readonly<Record<MeasurementUnit, ValueFormat>> = {
  seconds: 'seconds',
  microseconds: 'microseconds',
  count: 'count',
};

/**
 * The value in another format: a time converts between units, a bare number takes any format the report declares,
 * a count reads as a number. Any other change would relabel a quantity, so it does not bind.
 */
export function toFormat(resolved: ResolvedValue, target: ValueFormat): ResolvedValue {
  if (resolved.format === target) return resolved;
  if (TIME_FORMATS.has(resolved.format) && TIME_FORMATS.has(target))
    return { value: (resolved.value * SECONDS_PER[resolved.format]!) / SECONDS_PER[target]!, format: target };
  if (resolved.format === 'number' || (resolved.format === 'count' && target === 'number'))
    return { value: resolved.value, format: target };
  throw new BindingError(`a value in ${resolved.format} cannot read as ${target}`);
}

/** Whether a URI names a tool result of the session's tool-outputs, the only artifacts a chat surface points into. */
function isToolOutputUri(uri: string): boolean {
  try {
    return parseSessionArtifactUri(uri).category === 'tool-outputs';
  } catch {
    return false;
  }
}

/** A tool result a chat surface points into directly, by the bytes main pinned when the surface was written. */
function toolOutputDocument(closure: BindingClosure, binding: ToolOutputPointer): unknown {
  if (!closure.toolOutputs)
    throw new BindingError(
      `${closure.owner} binds tool results through the Evidence records it cites: name evidenceId and artifact`,
    );
  if (!isToolOutputUri(binding.toolOutput)) throw new BindingError(`${binding.toolOutput} is not a tool result`);
  if (!binding.expectedHash)
    throw new BindingError(`${binding.toolOutput} is not a tool result of ${closure.owner} that can be read`);
  return toolResultDocument(closure.sources.resolver, closure.sessionId, {
    uri: binding.toolOutput,
    expectedHash: binding.expectedHash,
  });
}

/**
 * The tool result behind a pointer: through an Evidence record, verified against the hash that record cites, or
 * straight into one of the session's tool results by its pinned hash.
 */
export function pointedDocument(closure: BindingClosure, binding: ResultPointer): unknown {
  if ('toolOutput' in binding) return toolOutputDocument(closure, binding);
  const evidence = closureEvidence(closure, binding.evidenceId);
  const ref = evidence.artifactRefs.find((item) => item.uri === binding.artifact);
  if (!ref) throw new BindingError(`evidence ${binding.evidenceId} does not cite ${binding.artifact}`);
  return toolResultDocument(closure.sources.resolver, closure.sessionId, ref);
}

/** What a pointer names, for the write echo. */
export function describePointer(binding: ResultPointer): string {
  return 'toolOutput' in binding
    ? `${binding.toolOutput}${binding.pointer}`
    : `${binding.evidenceId} ${binding.artifact}${binding.pointer}`;
}

/** A closed experiment whose five receipts verify and whose three measurements are one numeric method. */
export function closedMeasurement(closure: BindingClosure, experimentId: string): ExperimentMeasurement {
  const entry = closureExperiment(closure, experimentId);
  if (entry.record.status !== 'recorded' && entry.record.status !== 'rolled_back')
    throw new BindingError(`experiment ${experimentId} is ${entry.record.status}, not closed`);
  const unverified = Object.entries(entry.figure.phases).filter(([, state]) => state !== 'verified');
  if (unverified.length)
    throw new BindingError(
      `experiment ${experimentId} lacks verified receipts for ${unverified.map(([phase]) => phase).join(', ')}`,
    );
  if (!entry.figure.measurement) throw new BindingError(`experiment ${experimentId} has no numeric measurement`);
  return entry.figure.measurement;
}

function measurementSamples(measurement: ExperimentMeasurement, source: MeasurementValueSource): number[] {
  if (measurement.method === 'frame_timing') {
    if (source.eventId !== undefined || source.counterId !== undefined)
      throw new BindingError('frame timing is measured per frame, not per draw or counter');
    return measurement.samples[source.phase];
  }
  if (measurement.method === 'counters' && source.counterId === undefined)
    throw new BindingError('counter measurements need counterId: different counters do not add up');
  if (measurement.method === 'event_durations' && source.counterId !== undefined)
    throw new BindingError('event durations have no counters');
  const rows = measurement.rows.filter(
    (row) =>
      (source.eventId === undefined || row.eventId === source.eventId) &&
      (source.counterId === undefined || row.counterId === source.counterId),
  );
  if (!rows.length)
    throw new BindingError(`the measurement has no draw ${source.eventId ?? ''} ${source.counterId ?? ''}`.trim());
  return rows.flatMap((row) => (row.values[source.phase] === null ? [] : [row.values[source.phase]!]));
}

function resolveSource(closure: BindingClosure, source: ValueSource): ResolvedValue {
  if (source.from !== 'measurement') {
    const value = selectPointer(pointedDocument(closure, source), source.pointer);
    if (typeof value !== 'number' || !Number.isFinite(value))
      throw new BindingError(`${source.pointer} is ${value === null ? 'null' : typeof value}, not a finite number`);
    return { value, format: 'number' };
  }
  const measurement = closedMeasurement(closure, source.experimentId);
  const value = sampleStat(measurementSamples(measurement, source), source.stat);
  if (value === null) throw new BindingError(`the ${source.phase} phase has no samples here`);
  return { value, format: UNIT_FORMATS[measurement.unit] };
}

/** Two values in one unit: a bare number takes the other's unit, a time converts to the first one's. */
function aligned(a: ResolvedValue, b: ResolvedValue): [ResolvedValue, ResolvedValue] {
  return a.format === 'number' ? [toFormat(a, b.format), b] : [a, toFormat(b, a.format)];
}

export function resolveValue(closure: BindingClosure, expr: ValueExpr): ResolvedValue {
  if (!('op' in expr)) return resolveSource(closure, expr);
  const [a, b] = aligned(resolveSource(closure, expr.a), resolveSource(closure, expr.b));
  if (expr.op === 'delta') return { value: b.value - a.value, format: a.format };
  if (a.value === 0) throw new BindingError(`${expr.op} divides by the first value, which is 0`);
  if (expr.op === 'ratio') return { value: b.value / a.value, format: 'number' };
  return { value: (b.value - a.value) / Math.abs(a.value), format: 'percent' };
}

/** What a value source names, for the write echo. */
export function describeSource(expr: ValueExpr): string {
  if ('op' in expr) return `${expr.op}(${describeSource(expr.a)}, ${describeSource(expr.b)})`;
  if (expr.from !== 'measurement') return describePointer(expr);
  const scope = [
    expr.eventId === undefined ? '' : ` draw ${expr.eventId}`,
    expr.counterId === undefined ? '' : ` counter ${expr.counterId}`,
  ].join('');
  return `${expr.experimentId} ${expr.phase} ${expr.stat}${scope}`;
}

export function describeValue({ value, format }: ResolvedValue): string {
  return `${Number(value.toPrecision(6))} ${format}`;
}
