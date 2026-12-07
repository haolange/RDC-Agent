import { cn } from '../../lib/cn';
import { useUiLabels } from '../../lib/useUiLabels';
import type { ChartSeries } from './chartTypes';

/** The series a chart draws, swatch then name; present from two series up so identity never rests on color alone. */
export function ChartLegend({ series }: { series: readonly Pick<ChartSeries, 'id' | 'label' | 'tone'>[] }) {
  const labels = useUiLabels().chart;
  return (
    <ul className="ui-chart-legend" aria-label={labels.series}>
      {series.map((entry) => (
        <li key={entry.id} className="ui-chart-legend-item">
          <span className={cn('ui-chart-swatch', `is-tone-${entry.tone}`)} aria-hidden="true" />
          {entry.label}
        </li>
      ))}
    </ul>
  );
}
