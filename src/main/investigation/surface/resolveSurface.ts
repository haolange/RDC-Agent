import {
  SURFACE_LAYOUT_TYPES,
  type ArtifactTarget,
  type SurfaceNodeView,
  type SurfaceView,
} from '@shared/types/surface';
import { sampleSimulation } from '@shared/utils/simulation';
import { BindingError } from './evidencePointer';
import { closureClaim, closureImage } from './bindingClosure';
import { resolveInvestigationBlock } from './surfaceInvestigationBlocks';
import { resolveChart, resolveTable } from './surfaceRows';
import { describePointer, describeSource, describeValue, resolveValue, toFormat } from './surfaceValues';
import type { InvestigationBlockView } from '@shared/types/investigationVisualReport';
import type { ResolvedValue } from '@shared/types/presentationBlocks';
import type {
  ContentComponent,
  InvestigationBlock,
  SurfaceComponent,
  SurfaceEchoLine,
  SurfaceSpec,
  ValueExpr,
} from '@shared/types/surfaceSpec';
import type { BindingClosure } from './bindingClosure';
import type { ComposedSurfaceKind } from './surfaceSpecSchema';

type NodeView = SurfaceNodeView | InvestigationBlockView;
type ContentOf<T extends ContentComponent['type']> = Extract<ContentComponent, { type: T }> & { id: string };

/** What a surface binds against: the record closure (or why it is unavailable) and the report it may export. */
export interface SurfaceBindings {
  closure: BindingClosure | string;
  report: ArtifactTarget | null;
}

export interface SurfaceResolution {
  view: SurfaceView<InvestigationBlockView>;
  /** `components/<id>: reason` for every component that did not resolve. */
  failures: string[];
  echo: SurfaceEchoLine[];
}

interface Pass {
  kind: ComposedSurfaceKind;
  bindings: SurfaceBindings;
  echo: SurfaceEchoLine[];
}

const LAYOUT: ReadonlySet<string> = new Set(SURFACE_LAYOUT_TYPES);

const closureOf = (pass: Pass): BindingClosure => {
  if (typeof pass.bindings.closure === 'string') throw new BindingError(pass.bindings.closure);
  return pass.bindings.closure;
};

function boundValue(pass: Pass, path: string, label: string, expr: ValueExpr, format?: ResolvedValue['format']) {
  const raw = resolveValue(closureOf(pass), expr);
  const value = toFormat(raw, format ?? raw.format);
  pass.echo.push({ path, label, value: describeValue(value), source: describeSource(expr) });
  return value;
}

function stat(pass: Pass, path: string, component: ContentOf<'stat'>): NodeView {
  const value = boundValue(pass, path, component.label, component.value, component.format);
  const compareTo = component.compareTo
    ? boundValue(pass, `${path}/compareTo`, component.label, component.compareTo, value.format)
    : undefined;
  return {
    type: 'stat',
    label: component.label,
    value,
    ...(compareTo ? { compareTo } : {}),
    ...(component.caption ? { caption: component.caption } : {}),
  };
}

function text(pass: Pass, path: string, component: ContentOf<'text'>): NodeView {
  const values: Record<string, ResolvedValue> = {};
  for (const [name, bound] of Object.entries(component.values ?? {}))
    values[name] = boundValue(pass, `${path}/values/${name}`, `{${name}}`, bound.value, bound.format);
  return { type: 'text', markdown: component.markdown, values };
}

function valueTable(pass: Pass, path: string, component: ContentOf<'valueTable'>): NodeView {
  const closure = closureOf(pass);
  const raw = component.rows.map((row) => row.cells.map((cell) => resolveValue(closure, cell)));
  const format = component.format ?? raw[0]![0]!.format;
  const { baseline } = component;
  if (baseline !== undefined && baseline >= component.columns.length)
    throw new BindingError(`baseline ${baseline} is not one of the ${component.columns.length} columns`);
  let unchanged = 0;
  const rows = component.rows.map((row, rowIndex) => {
    const cells = raw[rowIndex]!.map((cell) => toFormat(cell, format));
    return {
      label: row.label,
      cells: cells.map((value, index) => {
        const same = baseline !== undefined && index !== baseline && value.value === cells[baseline]!.value;
        if (same) unchanged += 1;
        return { value, unchanged: same };
      }),
    };
  });
  pass.echo.push({
    path,
    label: component.title,
    value: `${rows.length} × ${component.columns.length} in ${format}, ${unchanged} unchanged`,
    source: component.rows
      .flatMap((row) => row.cells.map(describeSource))
      .slice(0, 3)
      .join('; '),
  });
  return { type: 'valueTable', title: component.title, columns: component.columns, rows };
}

function imageCompare(pass: Pass, path: string, component: ContentOf<'imageCompare'>): NodeView {
  const closure = closureOf(pass);
  const before = closureImage(closure, component.before);
  const after = closureImage(closure, component.after);
  if (before.uri === after.uri) throw new BindingError('before and after are the same image');
  const diff = component.diff ? closureImage(closure, component.diff) : undefined;
  pass.echo.push({ path, label: component.title, value: 'before → after', source: `${before.uri} → ${after.uri}` });
  return {
    type: 'imageCompare',
    title: component.title,
    before,
    after,
    ...(diff ? { diff } : {}),
    ...(component.caption ? { caption: component.caption } : {}),
  };
}

function actions(pass: Pass, component: ContentOf<'actions'>): NodeView {
  const items = component.items.map(({ label, action }) => {
    if (action.type === 'ask') return { label, action };
    if (action.type === 'openUsageReport') {
      if (pass.kind !== 'chat') throw new BindingError('only a chat interface opens the usage report');
      return { label, action };
    }
    if (!pass.bindings.report) throw new BindingError('this surface has no report to export');
    return { label, action: { type: 'exportDeveloperReport' as const, report: pass.bindings.report } };
  });
  return { type: 'actions', items };
}

function content(pass: Pass, path: string, component: SurfaceComponent): NodeView {
  switch (component.type) {
    case 'simulation': {
      const inputs = Object.fromEntries(
        Object.entries(component.inputs ?? {}).map(([name, expr]) => [name, boundValue(pass, path, name, expr)]),
      );
      const values = Object.fromEntries([
        ...Object.entries(inputs).map(([name, item]) => [name, item.value] as const),
        ...component.controls.map((c) => [c.name, c.initial] as const),
      ]);
      try {
        sampleSimulation({ simulation: component, values });
      } catch (error) {
        throw new BindingError(error instanceof Error ? error.message : 'invalid expression');
      }
      return {
        type: 'simulation',
        title: component.title,
        controls: component.controls,
        series: component.series,
        inputs,
      };
    }
    case 'heading':
      return { type: 'heading', text: component.text };
    case 'badges':
      return {
        type: 'badges',
        items: component.items.map((item) => ({ label: item.label, tone: item.tone ?? 'neutral' })),
      };
    case 'diagram':
      return { type: 'diagram', title: component.title, mermaid: component.mermaid };
    case 'text':
      return text(pass, path, component);
    case 'callout': {
      const { id: _id, claimId, ...rest } = component;
      if (!claimId) return rest;
      const verification = closureClaim(closureOf(pass), claimId).verification;
      pass.echo.push({ path, label: component.title, value: verification, source: claimId });
      return { ...rest, verification };
    }
    case 'stat':
      return stat(pass, path, component);
    case 'image': {
      const image = closureImage(closureOf(pass), component.image);
      pass.echo.push({ path, label: component.caption, value: image.expectedHash, source: image.uri });
      return {
        type: 'image',
        image,
        caption: component.caption,
        ...(component.region ? { region: component.region } : {}),
      };
    }
    case 'imageCompare':
      return imageCompare(pass, path, component);
    case 'chart': {
      const chart = resolveChart(closureOf(pass), component);
      const shape =
        chart.kind === 'timeline'
          ? `${chart.rows.length} spans`
          : `${chart.categories.length} categories × ${chart.series.length} series`;
      pass.echo.push({
        path,
        label: component.title,
        value: `${shape} in ${chart.format}`,
        source: component.source.from,
      });
      return { type: 'chart', title: component.title, chart };
    }
    case 'table': {
      const table = resolveTable(closureOf(pass), component.source);
      pass.echo.push({
        path,
        label: component.title,
        value: `${table.rows.length} rows`,
        source: describePointer(component.source),
      });
      return { type: 'table', title: component.title, table };
    }
    case 'valueTable':
      return valueTable(pass, path, component);
    case 'actions':
      return actions(pass, component);
    default:
      return resolveInvestigationBlock(
        closureOf(pass),
        path,
        component as InvestigationBlock & { id: string },
        pass.echo,
      );
  }
}

function layout(component: SurfaceComponent): NodeView {
  const { id: _id, ...view } = component;
  if (view.type === 'tabs') return { type: 'tabs', style: view.style ?? 'tabs', tabs: view.tabs };
  if (view.type === 'collapsible') return { ...view, open: view.open ?? false };
  return view as NodeView;
}

/**
 * Every component of a surface resolved against one set of bindings. Layout and narrative pass through; a component
 * whose binding does not resolve stands as unreadable with its reason, listed under its path, so a write can reject all
 * of them at once and a read can still draw the rest. Store failures are not binding failures and propagate.
 */
export function resolveSurface(
  kind: ComposedSurfaceKind,
  spec: SurfaceSpec,
  bindings: SurfaceBindings,
): SurfaceResolution {
  const pass: Pass = { kind, bindings, echo: [] };
  const failures: string[] = [];
  const nodes: Record<string, NodeView> = {};
  for (const component of spec.components) {
    const path = `components/${component.id}`;
    if (LAYOUT.has(component.type)) {
      nodes[component.id] = layout(component);
      continue;
    }
    try {
      nodes[component.id] = content(pass, path, component);
    } catch (error) {
      if (!(error instanceof BindingError)) throw error;
      failures.push(`${path}: ${error.message}`);
      nodes[component.id] = { type: 'unreadable', reason: error.message };
    }
  }
  return { view: { kind, root: spec.root, nodes }, failures, echo: pass.echo };
}
