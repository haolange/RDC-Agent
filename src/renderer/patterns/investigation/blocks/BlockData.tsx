import { useState } from 'react';
import { useI18n } from '../../../i18n';
import { Button } from '../../../ui/Button';

/** "Show data" under a figure that is not a chart of numbers: what the marks say, as rows of text. */
export function BlockData({ caption, columns, rows }: { caption: string; columns: string[]; rows: string[][] }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  if (!rows.length) return null;
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="investigation-block-data-toggle"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {t(open ? 'app.chart.hideData' : 'app.chart.showData')}
      </Button>
      {open ? (
        <div className="presentation-table-scroll">
          <table className="presentation-table">
            <caption className="visually-hidden">{caption}</caption>
            <thead>
              <tr>
                {columns.map((column) => (
                  <th key={column} scope="col">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={index}>
                  {row.map((cell, column) => (
                    <td key={column}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </>
  );
}
