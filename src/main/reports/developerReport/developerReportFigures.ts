import { diffLines } from '@shared/utils/lineDiff';
import { fillPlaceholders } from '@shared/utils/surfaceText';
import { code, demoteHeadings, formatted, heading, table } from './developerReportMarkdown';
import type { ImageAssets } from './developerReportAssets';
import type { DeveloperReportText } from './developerReportText';
import type { DeveloperReportInput } from './developerReportTypes';
import type { InvestigationBlockView, VisualReportView } from '@shared/types/investigationVisualReport';
import type { SurfaceNodeView } from '@shared/types/surface';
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

const rgbaText = ([r, g, b, a]: readonly [number, number, number, number | null]) =>
  [r, g, b, ...(a === null ? [] : [a])].map((channel) => Number(channel.toPrecision(4))).join(', ');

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
    case 'pixelSamples':
      return [
        `**${view.title}**`,
        table(
          ['', ...view.columns],
          view.rows.map((row) => [
            row.label,
            ...row.cells.map((cell) => (cell.unchanged ? t('unchanged') : rgbaText(cell.rgba))),
          ]),
        ),
      ];
    case 'evidenceChain':
      return [
        `**${view.title}**`,
        view.items
          .map((item, index) =>
            item.kind === 'claim'
              ? `${index + 1}. ${item.statement} (${code(item.verification)})`
              : `${index + 1}. ${item.summary} (${code(item.epistemic)})`,
          )
          .join('\n'),
      ];
  }
}

type FigureNode = SurfaceNodeView | InvestigationBlockView;

function leafMarkdown(context: BlockContext, id: string, view: FigureNode): string[] {
  const { t } = context;
  switch (view.type) {
    case 'text':
      return [demoteHeadings(fillPlaceholders(view.markdown, view.values, formatted), 3)];
    case 'callout': {
      const badge = view.verification ? ` (${code(view.verification)})` : '';
      const body = view.body ? ['>', ...view.body.split('\n').map((line) => `> ${line}`)] : [];
      return [[`> **${view.title}**${badge}`, ...body].join('\n')];
    }
    case 'badges':
      return [view.items.map((item) => item.label).join(' · ')];
    case 'stat': {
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
    case 'valueTable':
      return [
        `**${view.title}**`,
        table(
          ['', ...view.columns],
          view.rows.map((row) => [
            row.label,
            ...row.cells.map((cell) => (cell.unchanged ? t('unchanged') : formatted(cell.value))),
          ]),
        ),
      ];
    case 'diagram':
      return [`**${view.title}** (${t('schematic')})`, `\`\`\`mermaid\n${view.mermaid}\n\`\`\``];
    case 'actions':
      return [];
    case 'unreadable':
      return [`*${t('blockUnreadable', { path: code(`components/${id}`), reason: view.reason })}*`];
    default:
      return investigationMarkdown(context, view as InvestigationBlockView);
  }
}

/** One node and everything under it, depth first; a titled group or tab becomes a heading one level down. */
function nodeMarkdown(
  context: BlockContext,
  surface: VisualReportView['surface'],
  id: string,
  level: number,
): string[] {
  const view = surface.nodes[id]!;
  const below = (child: string, depth = level) => nodeMarkdown(context, surface, child, depth);
  const titled = (title: string | undefined, ids: readonly string[]) => [
    ...(title ? [heading(Math.min(level, 6), title)] : []),
    ...ids.flatMap((child) => below(child, title ? level + 1 : level)),
  ];
  switch (view.type) {
    case 'stack':
    case 'row':
    case 'grid':
      return view.children.flatMap((child) => below(child));
    case 'card':
      return titled(view.title, view.children);
    case 'collapsible':
      return titled(view.title, view.children);
    case 'tabs':
      return view.tabs.flatMap((tab) => titled(tab.label, [tab.child]));
    case 'heading':
      return [heading(Math.min(level, 6), view.text)];
    default:
      return leafMarkdown(context, id, view);
  }
}

/**
 * The visual report laid out on this exact report version, as plain Markdown in the order its tree reads: values as
 * resolved, charts as their data tables, diagrams as Mermaid, images from the same verified assets as the other
 * chapters. None when the report has no visual report.
 */
export function figuresChapter(input: DeveloperReportInput, t: DeveloperReportText, assets: ImageAssets): string[] {
  const visual = input.visualReport;
  if (!visual) return [];
  const body = nodeMarkdown({ t, assets }, visual.surface, visual.surface.root, 3);
  return [[heading(2, t('figures')), t('figuresSource', { title: visual.title }), ...body].join('\n\n')];
}
