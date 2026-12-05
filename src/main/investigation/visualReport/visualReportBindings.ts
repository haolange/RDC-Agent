import { bareInvestigationHash } from '@shared/types/renderdocInvestigation';
import { BindingError } from './evidencePointer';
import { resolveChart, resolveTable } from './visualReportRows';
import { describeSource, describeValue, resolveValue, toFormat } from './visualReportValues';
import type {
  ImageBinding,
  VisualBlock,
  VisualReportEchoLine,
  VisualReportRecord,
} from '@shared/types/investigationVisualReport';
import type { PresentationBlockView, PresentationImage, PresentationSlot } from '@shared/types/presentationBlocks';
import type { VisualReportClosure } from './visualReportClosure';

export interface ResolvedVisualReportBlocks {
  lead: PresentationSlot[];
  sections: Array<{ heading: string; blocks: PresentationSlot[] }>;
  /** `path: reason` for every block that did not resolve. */
  failures: string[];
  echo: VisualReportEchoLine[];
}

interface BindingPass {
  /** The closure, or why it is unavailable (the bound report no longer reads). */
  closure: VisualReportClosure | string;
  failures: string[];
  echo: VisualReportEchoLine[];
}

const closureOf = (pass: BindingPass): VisualReportClosure => {
  if (typeof pass.closure === 'string') throw new BindingError(pass.closure);
  return pass.closure;
};

function imageOf(closure: VisualReportClosure, binding: ImageBinding): PresentationImage {
  const hash = closure.images.get(binding.uri);
  if (hash === undefined) throw new BindingError(`${binding.uri} is not an image the report's evidence cites`);
  if (hash !== bareInvestigationHash(binding.expectedHash))
    throw new BindingError(`${binding.uri} is cited with sha256:${hash}, not ${binding.expectedHash}`);
  return { uri: binding.uri, expectedHash: `sha256:${hash}` };
}

function resolveMetric(
  pass: BindingPass,
  path: string,
  block: Extract<VisualBlock, { type: 'metric' }>,
): PresentationBlockView {
  const closure = closureOf(pass);
  const raw = resolveValue(closure, block.value);
  const value = toFormat(raw, block.format ?? raw.format);
  const compareTo = block.compareTo ? toFormat(resolveValue(closure, block.compareTo), value.format) : undefined;
  pass.echo.push({ path, label: block.label, value: describeValue(value), source: describeSource(block.value) });
  if (compareTo && block.compareTo)
    pass.echo.push({
      path: `${path}/compareTo`,
      label: block.label,
      value: describeValue(compareTo),
      source: describeSource(block.compareTo),
    });
  return {
    type: 'metric',
    label: block.label,
    value,
    ...(compareTo ? { compareTo } : {}),
    ...(block.caption ? { caption: block.caption } : {}),
  };
}

function resolveImageCompare(
  pass: BindingPass,
  path: string,
  block: Extract<VisualBlock, { type: 'imageCompare' }>,
): PresentationBlockView {
  const closure = closureOf(pass);
  const before = imageOf(closure, block.before);
  const after = imageOf(closure, block.after);
  if (before.uri === after.uri) throw new BindingError('before and after are the same image');
  const diff = block.diff ? imageOf(closure, block.diff) : undefined;
  pass.echo.push({ path, label: block.title, value: 'before → after', source: `${before.uri} → ${after.uri}` });
  return {
    type: 'imageCompare',
    title: block.title,
    before,
    after,
    ...(diff ? { diff } : {}),
    ...(block.caption ? { caption: block.caption } : {}),
  };
}

function resolveLeaf(pass: BindingPass, path: string, block: VisualBlock): PresentationBlockView {
  switch (block.type) {
    case 'text':
    case 'diagram':
      return block;
    case 'metric':
      return resolveMetric(pass, path, block);
    case 'image': {
      const image = imageOf(closureOf(pass), block.image);
      pass.echo.push({ path, label: block.caption, value: image.expectedHash, source: image.uri });
      return { ...block, image };
    }
    case 'imageCompare':
      return resolveImageCompare(pass, path, block);
    case 'chart': {
      const chart = resolveChart(closureOf(pass), block);
      const shape =
        chart.kind === 'timeline'
          ? `${chart.rows.length} spans`
          : `${chart.categories.length} categories × ${chart.series.length} series`;
      pass.echo.push({ path, label: block.title, value: `${shape} in ${chart.format}`, source: block.source.from });
      return { type: 'chart', title: block.title, chart };
    }
    case 'table': {
      const table = resolveTable(closureOf(pass), block.source);
      pass.echo.push({
        path,
        label: block.title,
        value: `${table.rows.length} rows`,
        source: `${block.source.evidenceId} ${block.source.artifact}${block.source.pointer}`,
      });
      return { type: 'table', title: block.title, table };
    }
    case 'columns':
      return {
        type: 'columns',
        columns: [
          block.columns[0].map((item, index) => resolveSlot(pass, `${path}/columns/0/${index}`, item)),
          block.columns[1].map((item, index) => resolveSlot(pass, `${path}/columns/1/${index}`, item)),
        ],
      };
  }
}

function resolveSlot(pass: BindingPass, path: string, block: VisualBlock): PresentationSlot {
  try {
    return { path, view: resolveLeaf(pass, path, block) };
  } catch (error) {
    if (!(error instanceof BindingError)) throw error;
    pass.failures.push(`${path}: ${error.message}`);
    return { path, view: { type: 'unreadable', reason: error.message } };
  }
}

/**
 * Every block of a visual report resolved against one report closure. A block that does not resolve stands as
 * unreadable with its reason, and the reason is listed under its path, so a write can reject all of them at once and a
 * read can still draw the rest. Store failures are not binding failures and propagate.
 */
export function resolveVisualReportBlocks(
  record: VisualReportRecord,
  closure: VisualReportClosure | string,
): ResolvedVisualReportBlocks {
  const pass: BindingPass = { closure, failures: [], echo: [] };
  return {
    lead: record.lead.map((block, index) => resolveSlot(pass, `lead/${index}`, block)),
    sections: record.sections.map((section, sectionIndex) => ({
      heading: section.heading,
      blocks: section.blocks.map((block, index) =>
        resolveSlot(pass, `sections/${sectionIndex}/blocks/${index}`, block),
      ),
    })),
    failures: pass.failures,
    echo: pass.echo,
  };
}
