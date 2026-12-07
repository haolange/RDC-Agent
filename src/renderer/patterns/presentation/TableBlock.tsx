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
              {view.table.columns.map((column) => (
                <th key={column.key} scope="col">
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
