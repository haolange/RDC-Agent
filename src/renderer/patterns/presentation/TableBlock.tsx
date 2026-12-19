import { useI18n } from '../../i18n';
import { formatScaled, valueScale, type ValueScale } from '../../lib/valueFormat';
import type { TableCell } from '@shared/types/presentationBlocks';
import type { SurfaceNodeView } from '@shared/types/surface';

type TableBlockView = Extract<SurfaceNodeView, { type: 'table' }>;

/** Each formatted column reads in one unit, chosen for its largest value. */
function columnScales(view: TableBlockView): Array<ValueScale | null> {
  return view.table.columns.map((column, index) => {
    if (!column.format) return null;
    const values = view.table.rows.flatMap((row) => {
      const cell = row[index];
      return typeof cell === 'number' ? [cell] : [];
    });
    return valueScale(column.format, values);
  });
}

/** Rows resolved from a tool result, under their column labels; numbers align right in their column's unit. */
export function TableBlock({ view }: { view: TableBlockView }) {
  const { language } = useI18n();
  const scales = columnScales(view);
  // A column of numbers aligns right, its label with it, so the heading sits over its figures.
  const numeric = view.table.columns.map(
    (_, index) =>
      view.table.rows.some((row) => typeof row[index] === 'number') &&
      view.table.rows.every((row) => row[index] === null || row[index] === undefined || typeof row[index] === 'number'),
  );
  const cellText = (cell: TableCell, scale: ValueScale | null) => {
    if (cell === null) return '—';
    if (typeof cell === 'number' && scale) return formatScaled(language, cell, scale);
    return String(cell);
  };
  return (
    <div className="presentation-figure">
      <div className="presentation-block-title">{view.title}</div>
      <div className="presentation-table-scroll">
        <table className="presentation-table">
          <thead>
            <tr>
              {view.table.columns.map((column, index) => (
                <th key={column.key} scope="col" className={numeric[index] ? 'is-numeric' : undefined}>
                  {column.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {view.table.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {view.table.columns.map((column, index) => {
                  const cell = row[index] ?? null;
                  return (
                    <td key={column.key} className={typeof cell === 'number' ? 'is-numeric' : undefined}>
                      {cellText(cell, scales[index] ?? null)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
