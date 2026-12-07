import { useI18n } from '../../i18n';
import { cn } from '../../lib/cn';
import { formatScaled, valueScale } from '../../lib/valueFormat';
import type { SurfaceNodeView } from '@shared/types/surface';

type ValueTableView = Extract<SurfaceNodeView, { type: 'valueTable' }>;

/**
 * Bound values by row and column, in one unit chosen for the largest of them. A cell equal to its row's baseline reads
 * "unchanged", its value in the tooltip, so what moved stands out.
 */
export function ValueTableBlock({ view }: { view: ValueTableView }) {
  const { t, language } = useI18n();
  const cells = view.rows.flatMap((row) => row.cells);
  const scale = valueScale(
    cells[0]!.value.format,
    cells.map((cell) => cell.value.value),
  );
  return (
    <div className="presentation-figure">
      <div className="presentation-block-title">{view.title}</div>
      <div className="presentation-table-scroll">
        <table className="presentation-table">
          <thead>
            <tr>
              <td />
              {view.columns.map((column, index) => (
                <th key={`${index}:${column}`} scope="col" className="is-numeric">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {view.rows.map((row, rowIndex) => (
              <tr key={`${rowIndex}:${row.label}`}>
                <th scope="row">{row.label}</th>
                {row.cells.map((cell, index) => {
                  const shown = formatScaled(language, cell.value.value, scale);
                  return (
                    <td key={index} className={cn('is-numeric', cell.unchanged && 'is-unchanged')}>
                      {cell.unchanged ? (
                        <span tabIndex={0} data-tooltip={shown}>
                          {t('presentation.unchanged')}
                        </span>
                      ) : (
                        shown
                      )}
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
