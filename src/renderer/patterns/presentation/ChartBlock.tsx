import { useI18n } from '../../i18n';
import { BarChart } from '../../ui/charts/BarChart';
import { LineChart } from '../../ui/charts/LineChart';
import { TimelineChart } from '../../ui/charts/TimelineChart';
import { chartFormatters, seriesTone } from './presentationFormat';
import { usePresentationSurface } from './presentationSurface';
import type { ChartSeries } from '../../ui/charts/chartTypes';
import type { ChartView } from '@shared/types/presentationBlocks';
import type { SurfaceNodeView } from '@shared/types/surface';

type ChartBlockView = Extract<SurfaceNodeView, { type: 'chart' }>;

function ChartFigure({ title, chart }: { title: string; chart: ChartView }) {
  const { t, language } = useI18n();
  // A card previews the chart; its numbers are in the visual report one click away.
  const dataTable = usePresentationSurface().mode !== 'card';
  const categoryHeader = t('presentation.category');
  if (chart.kind === 'timeline') {
    const format = chartFormatters(
      language,
      chart.format,
      chart.rows.flatMap((row) => [row.start, row.end]),
    );
    return (
      <TimelineChart
        title={title}
        categoryHeader={categoryHeader}
        spans={chart.rows}
        format={format}
        dataTable={dataTable}
      />
    );
  }
  const series: ChartSeries[] = chart.series.map((entry, index) => ({
    id: entry.id,
    label: entry.role ? t(`presentation.phase.${entry.role}`) : entry.label,
    tone: seriesTone(entry.role, index),
    values: entry.values.map((value) => (value === null ? null : { value })),
  }));
  const format = chartFormatters(
    language,
    chart.format,
    chart.series.flatMap((entry) => entry.values.filter((value): value is number => value !== null)),
  );
  const Chart = chart.kind === 'line' ? LineChart : BarChart;
  return (
    <Chart
      title={title}
      categoryHeader={categoryHeader}
      categories={chart.categories}
      series={series}
      format={format}
      dataTable={dataTable}
    />
  );
}

/** A chart of resolved rows or measured phases, titled, with its numbers behind "show data" outside a card. */
export function ChartBlock({ view }: { view: ChartBlockView }) {
  return (
    <div className="presentation-figure">
      <div className="presentation-block-title">{view.title}</div>
      <ChartFigure title={view.title} chart={view.chart} />
    </div>
  );
}
