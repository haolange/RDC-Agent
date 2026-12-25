import type { ChartView, ImageRegion, PresentationImage, ResolvedValue, TableView } from './presentationBlocks';

/**
 * A surface as a renderer draws it: a tree of nodes by id, every value already resolved by main. A chat answer, a
 * Canvas report and the usage report are all surfaces; one renderer draws them, and the owner of a surface draws the
 * nodes of its own domain (`Domain`). Nothing here knows where a value came from.
 */

export const SURFACE_KINDS = ['chat', 'canvas', 'usage'] as const;
export type SurfaceKind = (typeof SURFACE_KINDS)[number];

export const SURFACE_TONES = ['neutral', 'info', 'success', 'warning'] as const;
export type SurfaceTone = (typeof SURFACE_TONES)[number];

const SURFACE_LINK = /^session:\/\/surfaces\/([a-f0-9]{16})\.json#(sha256:[a-f0-9]{64})$/;

/**
 * A chat surface link, `session://surfaces/<name>.json#sha256:<hex>`: the stored spec by its content address. An
 * answer shows the surface where a paragraph holds only this link.
 */
export function parseSurfaceLink(link: string): { name: string; contentHash: string } | null {
  const match = SURFACE_LINK.exec(link);
  return match ? { name: match[1]!, contentHash: match[2]! } : null;
}

export function formatSurfaceLink(name: string, contentHash: string): string {
  return `session://surfaces/${name}.json#${contentHash}`;
}

/** One stored version of a record, as the reader opens it. */
export interface ArtifactTarget {
  artifactId: string;
  expectedHash: string;
}

/** What a person can do from a surface; main resolved every target. */
export type SurfaceActionView =
  | { type: 'ask'; prompt: string }
  | { type: 'exportDeveloperReport'; report: ArtifactTarget }
  | { type: 'openUsageReport' };

/** One cell of a value table: the value, and whether it equals the row's baseline cell. */
export interface ValueCell {
  value: ResolvedValue;
  unchanged: boolean;
}

export type SurfaceNodeView =
  | (import('../utils/simulation').Simulation & { inputs: Record<string, ResolvedValue> })
  | { type: 'stack'; children: string[] }
  | { type: 'row'; children: string[] }
  | { type: 'grid'; columns: 2 | 3 | 4; children: string[] }
  | { type: 'card'; title?: string; children: string[] }
  | { type: 'tabs'; style: 'tabs' | 'segmented'; tabs: Array<{ label: string; child: string }> }
  | { type: 'collapsible'; title: string; open: boolean; children: string[] }
  | { type: 'heading'; text: string }
  /** Markdown whose `{name}` placeholders the renderer fills with `values`, formatted for the reader's language. */
  | { type: 'text'; markdown: string; values: Record<string, ResolvedValue> }
  /** `verification` is a level of the owner's domain, drawn by the owner beside the title. */
  | { type: 'callout'; tone: SurfaceTone; title: string; body?: string; verification?: string }
  | { type: 'badges'; items: Array<{ label: string; tone: SurfaceTone }> }
  | { type: 'stat'; label: string; value: ResolvedValue; compareTo?: ResolvedValue; caption?: string }
  | { type: 'image'; image: PresentationImage; caption: string; region?: ImageRegion }
  | {
      type: 'imageCompare';
      title: string;
      before: PresentationImage;
      after: PresentationImage;
      diff?: PresentationImage;
      caption?: string;
    }
  | { type: 'chart'; title: string; chart: ChartView }
  | { type: 'table'; title: string; table: TableView }
  | { type: 'valueTable'; title: string; columns: string[]; rows: Array<{ label: string; cells: ValueCell[] }> }
  | { type: 'diagram'; title: string; mermaid: string }
  | { type: 'actions'; items: Array<{ label: string; action: SurfaceActionView }> }
  /** A node whose source no longer reads; the reason is technical and only reaches diagnostics. */
  | { type: 'unreadable'; reason: string };

export type SurfaceNodeType = SurfaceNodeView['type'];

/** The node types any surface may hold; every other type belongs to the surface owner's domain. */
export const SURFACE_NODE_TYPES = [
  'stack',
  'row',
  'grid',
  'card',
  'tabs',
  'collapsible',
  'simulation',
  'heading',
  'text',
  'callout',
  'badges',
  'stat',
  'image',
  'imageCompare',
  'chart',
  'table',
  'valueTable',
  'diagram',
  'actions',
  'unreadable',
] as const satisfies readonly SurfaceNodeType[];

/** Nodes that lay out other nodes; the rest are leaves. */
export const SURFACE_LAYOUT_TYPES = ['stack', 'row', 'grid', 'card', 'tabs', 'collapsible'] as const;

export interface SurfaceView<Domain extends { type: string } = never> {
  kind: SurfaceKind;
  root: string;
  nodes: Record<string, SurfaceNodeView | Domain>;
}

/** The ids a node lays out, in order; a leaf lays out none. */
export function surfaceChildren(view: { type: string }): readonly string[] {
  const node = view as SurfaceNodeView;
  if (node.type === 'tabs') return node.tabs.map((tab) => tab.child);
  return 'children' in node ? node.children : [];
}
