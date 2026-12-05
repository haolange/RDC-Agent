import { code, demoteHeadings, formatted, heading, table } from './developerReportMarkdown';
import type { ImageAssets } from './developerReportAssets';
import type { DeveloperReportText } from './developerReportText';
import type { DeveloperReportInput } from './developerReportTypes';
import type {
  ChartView,
  PresentationBlockView,
  PresentationImage,
  PresentationSlot,
  SeriesView,
  TableCell,
} from '@shared/types/presentationBlocks';

const ROLE_KEYS = { baseline: 'phaseBaseline', variant: 'phaseVariant', restored: 'phaseRestored' } as const;

const seriesLabel = (t: DeveloperReportText, series: SeriesView) =>
  series.role ? t(ROLE_KEYS[series.role]) : series.label;

const cellText = (value: TableCell): string => (value === null ? '—' : String(value));

function chartTable(t: DeveloperReportText, chart: ChartView): string {
  if (chart.kind === 'timeline')
    return table(
      ['', t('start'), t('end')],
      chart.rows.map((row) => [
        row.label,
        formatted({ value: row.start, format: chart.format }),
        formatted({ value: row.end, format: chart.format }),
      ]),
    );
  return table(
    ['', ...chart.series.map((series) => seriesLabel(t, series))],
    chart.categories.map((category, index) => [
      category,
      ...chart.series.map((series) => {
        const value = series.values[index];
        return value === null || value === undefined ? '—' : formatted({ value, format: chart.format });
      }),
    ]),
  );
}

type BlockContext = { t: DeveloperReportText; assets: ImageAssets };

const embed = ({ assets }: BlockContext, image: PresentationImage, label: string) =>
  assets.embed({ ...image, phase: null, visualRole: null }, label);

function blockMarkdown(context: BlockContext, slot: PresentationSlot): string[] {
  const { t } = context;
  const view: PresentationBlockView = slot.view;
  switch (view.type) {
    case 'text':
      return [demoteHeadings(view.markdown, 3)];
    case 'metric': {
      const value = formatted(view.value);
      const shown = view.compareTo ? `${formatted(view.compareTo)} → ${value}` : value;
      return [`- **${view.label}**: ${shown}`, ...(view.caption ? [`  ${view.caption}`] : [])];
    }
    case 'image':
      return [embed(context, view.image, view.caption), view.caption];
    case 'imageCompare':
      return [
        `**${view.title}**`,
        embed(context, view.before, t('roleBefore')),
        embed(context, view.after, t('roleAfter')),
        ...(view.diff ? [embed(context, view.diff, t('roleDiff'))] : []),
        ...(view.caption ? [view.caption] : []),
      ];
    case 'chart':
      return [`**${view.title}**`, chartTable(t, view.chart)];
    case 'table':
      return [
        `**${view.title}**`,
        table(
          view.table.columns.map((column) => column.label),
          view.table.rows.map((row) =>
            row.map((cell, index) => {
              const format = view.table.columns[index]?.format;
              return typeof cell === 'number' && format ? formatted({ value: cell, format }) : cellText(cell);
            }),
          ),
        ),
      ];
    case 'diagram':
      return [`**${view.title}** (${t('schematic')})`, `\`\`\`mermaid\n${view.mermaid}\n\`\`\``];
    case 'columns':
      return view.columns.flat().flatMap((item) => blockMarkdown(context, item));
    case 'unreadable':
      return [`*${t('blockUnreadable', { path: code(slot.path), reason: view.reason })}*`];
  }
}

/**
 * The visual report laid out on this exact report version, as plain Markdown: values as resolved, charts as their
 * data tables, diagrams as Mermaid, images from the same verified assets as the other chapters. None when the report
 * has no visual report.
 */
export function figuresChapter(input: DeveloperReportInput, t: DeveloperReportText, assets: ImageAssets): string[] {
  const visual = input.visualReport;
  if (!visual) return [];
  const context = { t, assets };
  const blocks = (slots: readonly PresentationSlot[]) =>
    slots.flatMap((slot) => blockMarkdown(context, slot)).join('\n\n');
  return [
    [
      heading(2, t('figures')),
      t('figuresSource', { title: visual.title }),
      blocks(visual.lead),
      ...visual.sections.map((section) => `${heading(3, section.heading)}\n\n${blocks(section.blocks)}`),
    ].join('\n\n'),
  ];
}
