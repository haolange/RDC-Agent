import type { ChartDatum, ChartFormatters, ChartSeries } from './chartTypes';

export interface ChartDataTableProps {
  caption: string;
  categoryHeader: string;
  categories: readonly string[];
  series: readonly ChartSeries[];
  format: ChartFormatters;
}

const cellText = (datum: ChartDatum | null, format: ChartFormatters): string => {
  if (!datum) return '—';
  const value = format.value(datum.value);
  if (datum.low === undefined || datum.high === undefined) return value;
  return `${value} (${format.value(datum.low)} – ${format.value(datum.high)})`;
};

/** The chart's values as a table: the same numbers for readers who cannot or do not want to read the marks. */
export function ChartDataTable({ caption, categoryHeader, categories, series, format }: ChartDataTableProps) {
  return (
    <div className="ui-chart-table-scroll">
      <table className="ui-chart-table">
        <caption className="ui-chart-table-caption">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">{categoryHeader}</th>
            {series.map((entry) => (
              <th key={entry.id} scope="col">
                {entry.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {categories.map((category, row) => (
            <tr key={`${row}:${category}`}>
              <th scope="row">{category}</th>
              {series.map((entry) => (
                <td key={entry.id}>{cellText(entry.values[row] ?? null, format)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
