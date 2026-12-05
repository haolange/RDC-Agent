import { diffLines } from '@shared/utils/lineDiff';
import { code, demoteHeadings, formatted, heading, table } from './developerReportMarkdown';
import type { ImageAssets } from './developerReportAssets';
import type { DeveloperReportText } from './developerReportText';
import type { DeveloperReportInput } from './developerReportTypes';
import type { InvestigationBlockView, VisualReportSlot } from '@shared/types/investigationVisualReport';
import type { ChartView, PresentationImage, SeriesView, TableCell, TableView } from '@shared/types/presentationBlocks';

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

function tableMarkdown(view: TableView): string {
  return table(
    view.columns.map((column) => column.label),
    view.rows.map((row) =>
      row.map((cell, index) => {
        const format = view.columns[index]?.format;
        return typeof cell === 'number' && format ? formatted({ value: cell, format }) : cellText(cell);
      }),
    ),
  );
}

const mermaidLabel = (label: string) => `"${label.replace(/"/g, '#quot;')}"`;

/** A pass graph as Mermaid: observed elements solid, reconstructed or inferred ones dashed. */
function passGraphMermaid(view: Extract<InvestigationBlockView, { type: 'passGraph' }>): string {
  const key = new Map(view.nodes.map((node, index) => [node.id, `n${index}`]));
  return [
    'flowchart TD',
    ...view.nodes.map(
      (node) =>
        `  ${key.get(node.id)}${node.basis === 'observed' ? '[' : '(['}${mermaidLabel(node.label)}${node.basis === 'observed' ? ']' : '])'}`,
    ),
    ...view.edges.map(
      (edge) => `  ${key.get(edge.from)} ${edge.basis === 'observed' ? '-->' : '-.->'} ${key.get(edge.to)}`,
    ),
  ].join('\n');
}

function investigationMarkdown(context: BlockContext, view: InvestigationBlockView): string[] {
  const { t } = context;
  switch (view.type) {
    case 'claim':
      return [`> ${view.claim.statement}`, `- ${t('verification')}: ${code(view.claim.verification)}`];
    case 'experiment':
      return [t('experimentSee', { id: code(view.experiment.experimentId), status: view.experiment.status })];
    case 'pixelEvidence':
      return [
        embed(context, view.image, view.caption ?? ''),
        `${view.region.width}×${view.region.height} @ (${view.region.x}, ${view.region.y})`,
        tableMarkdown(view.readings),
        ...(view.caption ? [view.caption] : []),
      ];
    case 'passGraph':
      return [`**${view.title}** (${t('reconstructionCaveat')})`, `\`\`\`mermaid\n${passGraphMermaid(view)}\n\`\`\``];
    case 'resourceLifetime':
      return [
        `**${view.title}**`,
        ...(view.incomplete ? [`*${t('usageIncomplete')}*`] : []),
        table(
          [t('lane'), t('event'), t('access')],
          view.lanes.flatMap((lane) => lane.marks.map((mark) => [lane.label, String(mark.eventId), code(mark.access)])),
        ),
      ];
    case 'gpuTiming':
      return [`**${view.title}** (${t('replayGainCaveat')})`, chartTable(t, view.chart)];
    case 'shaderDiff':
      return [
        `**${view.title}**`,
        `\`\`\`diff\n${diffLines(view.before, view.after)
          .map((line) => `${line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}${line.text}`)
          .join('\n')}\n\`\`\``,
        ...(view.caption ? [view.caption] : []),
      ];
    case 'captureAlignment':
      return [
        `**${view.title}**`,
        table(
          ['', ...view.captures],
          view.rows.map((row) => [
            row.axis,
            ...row.cells.map((cell) => (cell ? `${cell.statement} (${code(cell.verification)})` : t('unknownCell'))),
          ]),
        ),
      ];
  }
}

function blockMarkdown(context: BlockContext, slot: VisualReportSlot): string[] {
  const { t } = context;
  const view = slot.view;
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
      return [`**${view.title}**`, tableMarkdown(view.table)];
    case 'diagram':
      return [`**${view.title}** (${t('schematic')})`, `\`\`\`mermaid\n${view.mermaid}\n\`\`\``];
    case 'columns':
      return view.columns.flat().flatMap((item) => blockMarkdown(context, item));
    case 'unreadable':
      return [`*${t('blockUnreadable', { path: code(slot.path), reason: view.reason })}*`];
    default:
      return investigationMarkdown(context, view);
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
  const blocks = (slots: readonly VisualReportSlot[]) =>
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
