import { useState } from 'react';
import { useUiLabels } from '../../lib/useUiLabels';
import { Button } from '../Button';
import { ChartDataTable, type ChartDataTableProps } from './ChartDataTable';

/** "Show data" under a chart: the same numbers as a table, for readers who cannot or do not want to read the marks. */
export function ChartDataDisclosure(props: ChartDataTableProps) {
  const labels = useUiLabels().chart;
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="ui-chart-data-toggle"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? labels.hideData : labels.showData}
      </Button>
      {open && <ChartDataTable {...props} />}
    </>
  );
}
