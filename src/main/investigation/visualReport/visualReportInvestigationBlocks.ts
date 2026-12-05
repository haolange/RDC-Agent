import { VISUAL_REPORT_LIMITS as LIMITS } from '@shared/types/investigationVisualReport';
import { TIME_FORMATS } from '@shared/types/presentationBlocks';
import { BindingError, selectPointer } from './evidencePointer';
import { closureImage } from './visualReportClosure';
import { cellOf, pointedRows, resolveChart, resolveTable, type Row } from './visualReportRows';
import { closedMeasurement, pointedDocument } from './visualReportValues';
import type {
  FigureBasis,
  InvestigationBlock,
  InvestigationBlockView,
  RecordCite,
  ResourceAccess,
  TextBinding,
  VisualReportEchoLine,
} from '@shared/types/investigationVisualReport';
import type { ChartView } from '@shared/types/presentationBlocks';
import type { ClaimRecord } from '@shared/types/renderdocInvestigation';
import type { VisualReportClosure } from './visualReportClosure';

type BlockOf<T extends InvestigationBlock['type']> = Extract<InvestigationBlock, { type: T }>;
type Resolved = { view: InvestigationBlockView; echo: Omit<VisualReportEchoLine, 'path'> };

function claimOf(closure: VisualReportClosure, claimId: string): ClaimRecord {
  const claim = closure.claims.get(claimId);
  if (!claim) throw new BindingError(`claim ${claimId} is not one of the report's claims`);
  return claim;
}

/** Observed when the cited record is an observation; a reconstruction or an inference draws dashed. */
function basisOf(closure: VisualReportClosure, cite: RecordCite): FigureBasis {
  if ('claimId' in cite) {
    const claim = claimOf(closure, cite.claimId);
    return claim.epistemic === 'observed' && claim.verification !== 'reconstructed' ? 'observed' : 'inferred';
  }
  const evidence = closure.evidence.get(cite.evidenceId);
  if (!evidence) throw new BindingError(`evidence ${cite.evidenceId} is not in the report's closure`);
  return evidence.epistemicStatus === 'observed' ? 'observed' : 'inferred';
}

function passGraph(closure: VisualReportClosure, block: BlockOf<'passGraph'>): Resolved {
  const ids = new Set<string>();
  for (const node of block.nodes) {
    if (ids.has(node.id)) throw new BindingError(`node id "${node.id}" is used twice`);
    ids.add(node.id);
  }
  const pairs = new Set<string>();
  block.edges.forEach((edge, index) => {
    if (!ids.has(edge.from) || !ids.has(edge.to))
      throw new BindingError(`edge ${index} joins "${edge.from}" → "${edge.to}", which are not both nodes`);
    if (edge.from === edge.to) throw new BindingError(`edge ${index} joins "${edge.from}" to itself`);
    const pair = `${edge.from}\u0000${edge.to}`;
    if (pairs.has(pair)) throw new BindingError(`edge ${edge.from} → ${edge.to} is listed twice`);
    pairs.add(pair);
  });
  const nodes = block.nodes.map((node) => ({
    id: node.id,
    label: node.label,
    ...(node.group ? { group: node.group } : {}),
    basis: basisOf(closure, node.cites),
  }));
  const edges = block.edges.map((edge) => ({ from: edge.from, to: edge.to, basis: basisOf(closure, edge.cites) }));
  const inferred = [...nodes, ...edges].filter((item) => item.basis === 'inferred').length;
  return {
    view: { type: 'passGraph', title: block.title, nodes, edges },
    echo: {
      label: block.title,
      value: `${nodes.length} nodes, ${edges.length} edges, ${inferred} inferred`,
      source: 'claims and evidence',
    },
  };
}

const accessOf = (read: boolean, write: boolean): ResourceAccess => {
  if (read && write) return 'readWrite';
  if (write) return 'write';
  return read ? 'read' : 'bound';
};

function flagOf(row: Row, key: string | undefined, index: number): boolean {
  if (!key) return false;
  const value = cellOf(row, key);
  if (value !== null && typeof value !== 'boolean')
    throw new BindingError(`row ${index} has "${key}" = ${JSON.stringify(value)}, not true, false or null`);
  return value === true;
}

/** The tool result's own word that the array holds only part of what was asked: a truncated or partial parent. */
function partialParent(closure: VisualReportClosure, binding: TextBinding): boolean {
  const parentPointer = binding.pointer.slice(0, binding.pointer.lastIndexOf('/'));
  const parent = selectPointer(pointedDocument(closure, binding), parentPointer);
  if (!parent || typeof parent !== 'object' || Array.isArray(parent)) return false;
  const flags = parent as Record<string, unknown>;
  return flags.truncated === true || flags.partial === true;
}

function resourceLifetime(closure: VisualReportClosure, block: BlockOf<'resourceLifetime'>): Resolved {
  const keys = new Set(block.source.columns.map((column) => column.key));
  for (const key of [block.event, block.lane, block.read, block.write])
    if (key !== undefined && !keys.has(key)) throw new BindingError(`"${key}" is not one of the columns`);
  const rows = pointedRows(closure, block.source, LIMITS.lifetimeRows);
  const lanes = new Map<string, Array<{ eventId: number; access: ResourceAccess }>>();
  rows.forEach((row, index) => {
    const eventId = cellOf(row, block.event);
    if (typeof eventId !== 'number' || !Number.isInteger(eventId) || eventId < 0)
      throw new BindingError(`row ${index} has "${block.event}" = ${JSON.stringify(eventId)}, not an event id`);
    const label = String(cellOf(row, block.lane) ?? '');
    const access = accessOf(flagOf(row, block.read, index), flagOf(row, block.write, index));
    lanes.set(label, [...(lanes.get(label) ?? []), { eventId, access }]);
  });
  if (!lanes.size) throw new BindingError(`${block.source.pointer} is empty; a lifetime needs at least one usage`);
  if (lanes.size > LIMITS.lifetimeLanes)
    throw new BindingError(
      `the usage has ${lanes.size} lanes; point at one resource's usage (at most ${LIMITS.lifetimeLanes})`,
    );
  const incomplete = partialParent(closure, block.source);
  return {
    view: {
      type: 'resourceLifetime',
      title: block.title,
      lanes: [...lanes].map(([label, marks]) => ({ label, marks: marks.sort((a, b) => a.eventId - b.eventId) })),
      incomplete,
    },
    echo: {
      label: block.title,
      value: `${rows.length} usages in ${lanes.size} lanes${incomplete ? ', incomplete' : ''}`,
      source: `${block.source.evidenceId} ${block.source.artifact}${block.source.pointer}`,
    },
  };
}

function gpuTimingChart(closure: VisualReportClosure, block: BlockOf<'gpuTiming'>): ChartView {
  const { source } = block;
  if (source.from === 'experiment') {
    const measurement = closedMeasurement(closure, source.experimentId);
    if (measurement.method === 'counters')
      throw new BindingError(`experiment ${source.experimentId} measured counters; chart them with a chart block`);
    const kind = measurement.method === 'frame_timing' ? 'line' : 'bar';
    return resolveChart(closure, {
      kind,
      title: block.title,
      format: block.format,
      source: { from: 'measurement', experimentId: source.experimentId, eventIds: source.eventIds },
    });
  }
  const duration = source.rows.columns.find((column) => column.key === source.duration);
  if (!duration) throw new BindingError(`the duration "${source.duration}" is not one of the columns`);
  const format = block.format ?? duration.format;
  if (!format || !TIME_FORMATS.has(format))
    throw new BindingError('a GPU timing shows times: give the duration column or the block a time format');
  const rows = {
    ...source.rows,
    columns: source.rows.columns.filter((column) => [source.category, source.duration].includes(column.key)),
  };
  const chart = resolveChart(closure, {
    kind: 'bar',
    title: block.title,
    format,
    source: { from: 'rows', rows, category: source.category },
  });
  if (chart.kind === 'timeline') throw new BindingError('a GPU timing charts durations as bars');
  const values = chart.series[0]!.values;
  const order = chart.categories
    .map((_, index) => index)
    .sort((a, b) => (values[b] ?? -Infinity) - (values[a] ?? -Infinity));
  return {
    ...chart,
    categories: order.map((index) => chart.categories[index]!),
    series: chart.series.map((series) => ({ ...series, values: order.map((index) => series.values[index] ?? null) })),
  };
}

function shaderText(closure: VisualReportClosure, binding: TextBinding, side: string): string {
  const value = selectPointer(pointedDocument(closure, binding), binding.pointer);
  if (typeof value !== 'string') throw new BindingError(`the ${side} ${binding.pointer} is not text`);
  if (value.length > LIMITS.shaderText)
    throw new BindingError(
      `the ${side} text has ${value.length} characters; point at one shader (at most ${LIMITS.shaderText})`,
    );
  return value;
}

function captureAlignment(closure: VisualReportClosure, block: BlockOf<'captureAlignment'>): Resolved {
  const captureRefs = block.captures.map((capture) => {
    const world = closure.worldState(capture.worldStateId);
    if (!world) throw new BindingError(`world state ${capture.worldStateId} does not resolve`);
    return world.captureRef;
  });
  const rows = block.rows.map((row, rowIndex) => {
    if (row.cells.length !== block.captures.length)
      throw new BindingError(`rows/${rowIndex} has ${row.cells.length} cells for ${block.captures.length} captures`);
    return {
      axis: row.axis,
      cells: row.cells.map((cell, column) => {
        if (!cell) return null;
        const claim = claimOf(closure, cell.claimId);
        const claimCapture = closure.worldState(claim.worldStateId)?.captureRef;
        if (claimCapture !== captureRefs[column])
          throw new BindingError(
            `rows/${rowIndex}/cells/${column}: claim ${claim.claimId} is about ${claimCapture ?? 'an unknown capture'}, not ${block.captures[column]!.label}`,
          );
        return { statement: claim.statement, verification: claim.verification };
      }),
    };
  });
  const filled = rows.flatMap((row) => row.cells).filter(Boolean).length;
  return {
    view: {
      type: 'captureAlignment',
      title: block.title,
      captures: block.captures.map((capture) => capture.label),
      rows,
    },
    echo: {
      label: block.title,
      value: `${rows.length} axes × ${block.captures.length} captures, ${filled} claims`,
      source: 'claims',
    },
  };
}

function resolveCited(closure: VisualReportClosure, block: InvestigationBlock): Resolved {
  switch (block.type) {
    case 'claim': {
      const claim = claimOf(closure, block.claimId);
      return {
        view: { type: 'claim', claim },
        echo: { label: 'claim', value: claim.verification, source: claim.claimId },
      };
    }
    case 'experiment': {
      const entry = closure.experiments.get(block.experimentId);
      if (!entry) throw new BindingError(`experiment ${block.experimentId} is not part of the report`);
      const verified = Object.values(entry.figure.phases).filter((state) => state === 'verified').length;
      return {
        view: { type: 'experiment', experiment: entry.record, figure: entry.figure },
        echo: {
          label: 'experiment',
          value: `${entry.record.status}, ${verified}/5 receipts verified`,
          source: block.experimentId,
        },
      };
    }
    case 'pixelEvidence': {
      const image = closureImage(closure, block.image);
      const readings = resolveTable(closure, block.readings);
      return {
        view: {
          type: 'pixelEvidence',
          image,
          region: block.region,
          readings,
          ...(block.caption ? { caption: block.caption } : {}),
        },
        echo: {
          label: block.caption ?? 'pixel evidence',
          value: `${readings.rows.length} readings`,
          source: image.uri,
        },
      };
    }
    case 'passGraph':
      return passGraph(closure, block);
    case 'resourceLifetime':
      return resourceLifetime(closure, block);
    case 'gpuTiming': {
      const chart = gpuTimingChart(closure, block);
      const shape =
        chart.kind === 'timeline'
          ? `${chart.rows.length} spans`
          : `${chart.categories.length} × ${chart.series.length}`;
      return {
        view: { type: 'gpuTiming', title: block.title, chart },
        echo: { label: block.title, value: `${shape} in ${chart.format}`, source: block.source.from },
      };
    }
    case 'shaderDiff': {
      const before = shaderText(closure, block.before, 'before');
      const after = shaderText(closure, block.after, 'after');
      if (before === after) throw new BindingError('before and after are the same text');
      return {
        view: {
          type: 'shaderDiff',
          title: block.title,
          before,
          after,
          ...(block.caption ? { caption: block.caption } : {}),
        },
        echo: {
          label: block.title,
          value: `${before.split('\n').length} → ${after.split('\n').length} lines`,
          source: `${block.before.evidenceId} → ${block.after.evidenceId}`,
        },
      };
    }
    case 'captureAlignment':
      return captureAlignment(closure, block);
  }
}

/** One investigation block resolved against the report's closure, with the line echoed to the model after a write. */
export function resolveInvestigationBlock(
  closure: VisualReportClosure,
  path: string,
  block: InvestigationBlock,
  echo: VisualReportEchoLine[],
): InvestigationBlockView {
  const resolved = resolveCited(closure, block);
  echo.push({ path, ...resolved.echo });
  return resolved.view;
}
