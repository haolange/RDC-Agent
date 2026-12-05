import { MEASURED_PHASES } from '@shared/types/investigationFigures';
import { VISUAL_REPORT_LIMITS as LIMITS } from '@shared/types/investigationVisualReport';
import { sampleStat } from '@shared/utils/sampleStats';
import { BindingError, selectPointer } from './evidencePointer';
import { closedMeasurement, pointedDocument, toFormat, UNIT_FORMATS } from './visualReportValues';
import type { MeasuredPhase, MeasurementRow } from '@shared/types/investigationFigures';
import type { ChartSource, RowsBinding } from '@shared/types/investigationVisualReport';
import type { ChartView, SeriesView, TableCell, TableView, ValueFormat } from '@shared/types/presentationBlocks';
import type { VisualReportClosure } from './visualReportClosure';

export type Row = Record<string, unknown>;
type MeasurementChartSource = Extract<ChartSource, { from: 'measurement' }>;

const CELL_TEXT_LIMIT = 400;

/** The object rows at a pointer, each named column present in at least one of them. */
export function pointedRows(closure: VisualReportClosure, binding: RowsBinding, limit: number): Row[] {
  const value = selectPointer(pointedDocument(closure, binding), binding.pointer);
  if (!Array.isArray(value)) throw new BindingError(`${binding.pointer} is not an array`);
  if (value.length > limit)
    throw new BindingError(`${binding.pointer} has ${value.length} rows; point at a narrower array (at most ${limit})`);
  value.forEach((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row))
      throw new BindingError(`row ${index} of ${binding.pointer} is not an object`);
  });
  const rows = value as Row[];
  for (const { key } of binding.columns)
    if (!rows.some((row) => Object.hasOwn(row, key)))
      throw new BindingError(`no row of ${binding.pointer} has "${key}"`);
  return rows;
}

/** A cell as the data has it; nested data reads as its JSON text. */
export function cellOf(row: Row, key: string): TableCell {
  const value = row[key];
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  const text = JSON.stringify(value);
  return text.length > CELL_TEXT_LIMIT ? `${text.slice(0, CELL_TEXT_LIMIT - 1)}…` : text;
}

function numericCell(row: Row, key: string, index: number): number | null {
  const value = cellOf(row, key);
  if (value !== null && typeof value !== 'number')
    throw new BindingError(`row ${index} has "${key}" = ${JSON.stringify(value)}, not a number`);
  return value;
}

export function resolveTable(closure: VisualReportClosure, binding: RowsBinding): TableView {
  const rows = pointedRows(closure, binding, LIMITS.tableRows);
  return {
    columns: binding.columns.map(({ key, label, format }) => ({ key, label, ...(format ? { format } : {}) })),
    rows: rows.map((row) => binding.columns.map(({ key }) => cellOf(row, key))),
  };
}

/** The one format of a chart's axis: the declared one, else the series columns' shared one, else a bare number. */
function axisFormat(binding: RowsBinding, seriesKeys: readonly string[], declared: ValueFormat | undefined) {
  const formats = new Set(
    binding.columns.flatMap((column) => (seriesKeys.includes(column.key) && column.format ? [column.format] : [])),
  );
  if (formats.size > 1) throw new BindingError('the series columns declare different formats; a chart has one axis');
  const own = [...formats][0];
  if (declared && own && declared !== own)
    throw new BindingError(`the chart declares ${declared} while its columns declare ${own}`);
  return declared ?? own ?? 'number';
}

function rowsChart(
  closure: VisualReportClosure,
  source: Extract<ChartSource, { from: 'rows' }>,
  kind: ChartView['kind'],
  declared: ValueFormat | undefined,
): ChartView {
  const { rows: binding, category } = source;
  if (!binding.columns.some((column) => column.key === category))
    throw new BindingError(`the category "${category}" is not one of the columns`);
  const seriesKeys = binding.columns.map((column) => column.key).filter((key) => key !== category);
  const format = axisFormat(binding, seriesKeys, declared);
  const rows = pointedRows(closure, binding, kind === 'line' ? LIMITS.linePoints : LIMITS.chartCategories);
  if (!rows.length) throw new BindingError(`${binding.pointer} is empty; a chart needs at least one row`);
  const labelOf = (row: Row) => String(cellOf(row, category) ?? '');
  if (kind === 'timeline') {
    if (seriesKeys.length !== 2) throw new BindingError('a timeline takes a start column and an end column');
    const [startKey, endKey] = seriesKeys as [string, string];
    return {
      kind,
      format,
      rows: rows.map((row, index) => {
        const start = numericCell(row, startKey, index);
        const end = numericCell(row, endKey, index);
        if (start === null || end === null || end < start)
          throw new BindingError(`row ${index} has no start and end with end ≥ start`);
        return { label: labelOf(row), start, end };
      }),
    };
  }
  if (!seriesKeys.length || seriesKeys.length > LIMITS.chartSeries)
    throw new BindingError(`a chart takes 1–${LIMITS.chartSeries} series columns besides the category`);
  return {
    kind,
    format,
    categories: rows.map(labelOf),
    series: seriesKeys.map((key) => ({
      id: key,
      label: binding.columns.find((column) => column.key === key)!.label,
      values: rows.map((row, index) => numericCell(row, key, index)),
    })),
  };
}

const phaseSeries = (values: (phase: MeasuredPhase) => Array<number | null>): SeriesView[] =>
  MEASURED_PHASES.map((phase) => ({ id: phase, label: '', role: phase, values: values(phase) }));

/** The draws a keyed measurement charts: one counter at most, the named draws in order, else every draw that fits. */
function chartedRows(rows: readonly MeasurementRow[], source: MeasurementChartSource, counters: boolean) {
  if (counters && source.counterId === undefined)
    throw new BindingError('counter measurements chart one counter: name counterId');
  if (!counters && source.counterId !== undefined) throw new BindingError('event durations have no counters');
  const scoped = rows.filter((row) => source.counterId === undefined || row.counterId === source.counterId);
  if (!source.eventIds) {
    if (scoped.length > LIMITS.chartCategories)
      throw new BindingError(
        `the experiment measured ${scoped.length} draws; name at most ${LIMITS.chartCategories} in eventIds`,
      );
    if (!scoped.length) throw new BindingError(`the measurement has no counter ${source.counterId}`);
    return scoped;
  }
  return source.eventIds.map((eventId) => {
    const row = scoped.find((item) => item.eventId === eventId);
    if (!row) throw new BindingError(`the measurement has no draw ${eventId}`);
    return row;
  });
}

function measurementChart(
  closure: VisualReportClosure,
  source: MeasurementChartSource,
  kind: ChartView['kind'],
  title: string,
): Omit<Extract<ChartView, { kind: 'bar' | 'line' }>, 'format'> & { unit: ValueFormat } {
  if (kind === 'timeline') throw new BindingError('a timeline charts rows with a start and an end');
  const measurement = closedMeasurement(closure, source.experimentId);
  const unit = UNIT_FORMATS[measurement.unit];
  if (measurement.method === 'frame_timing') {
    if (source.eventIds || source.counterId !== undefined)
      throw new BindingError('frame timing is measured per frame, not per draw or counter');
    if (kind === 'bar')
      return {
        kind,
        unit,
        categories: [title],
        series: phaseSeries((p) => [sampleStat(measurement.samples[p], 'median')]),
      };
    const length = Math.max(...MEASURED_PHASES.map((phase) => measurement.samples[phase].length));
    if (length > LIMITS.linePoints)
      throw new BindingError(`each phase has up to ${length} frames; a line shows at most ${LIMITS.linePoints}`);
    return {
      kind,
      unit,
      categories: Array.from({ length }, (_, index) => String(index + 1)),
      series: phaseSeries((phase) => Array.from({ length }, (_, index) => measurement.samples[phase][index] ?? null)),
    };
  }
  const rows = chartedRows(measurement.rows, source, measurement.method === 'counters');
  return {
    kind,
    unit,
    categories: rows.map((row) => `Draw ${row.eventId}`),
    series: phaseSeries((phase) => rows.map((row) => row.values[phase])),
  };
}

/** A chart's resolved data, in the declared format where the source's unit converts to it. */
export function resolveChart(
  closure: VisualReportClosure,
  block: { kind: ChartView['kind']; title: string; source: ChartSource; format?: ValueFormat },
): ChartView {
  if (block.source.from === 'rows') return rowsChart(closure, block.source, block.kind, block.format);
  const { unit, ...chart } = measurementChart(closure, block.source, block.kind, block.title);
  const format = block.format ?? unit;
  // Unit changes are linear, so one factor converts every sample (and rejects a format the unit cannot read as).
  const factor = toFormat({ value: 1, format: unit }, format).value;
  const convert = (value: number | null) => (value === null ? null : value * factor);
  return { ...chart, format, series: chart.series.map((item) => ({ ...item, values: item.values.map(convert) })) };
}
