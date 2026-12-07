import type { FigureBasis } from '@shared/types/investigationVisualReport';

export interface PassGraphNode {
  id: string;
  label: string;
  group?: string;
  basis: FigureBasis;
}

export interface PassGraphEdge {
  from: string;
  to: string;
  basis: FigureBasis;
}

export interface PassGraph {
  nodes: readonly PassGraphNode[];
  edges: readonly PassGraphEdge[];
}

/** A node as drawn: a pass, or a folded group standing for its passes. */
export interface VisibleNode extends PassGraphNode {
  /** The passes a folded group stands for; absent on a pass. */
  members?: number;
}

export interface PlacedNode extends VisibleNode {
  layer: number;
  x: number;
  y: number;
}

export interface PlacedEdge extends PassGraphEdge {
  /** The SVG path from the source's right side to the target's left side; a back edge loops below both. */
  path: string;
  back: boolean;
}

export interface PassGraphLayout {
  width: number;
  height: number;
  nodes: PlacedNode[];
  edges: PlacedEdge[];
}

export const NODE_WIDTH = 152;
export const NODE_HEIGHT = 32;
const COLUMN_GAP = 56;
const ROW_GAP = 14;
const PADDING = 8;
const BARYCENTER_SWEEPS = 4;
/** Groups this large fold into one node once the graph has more passes than fit at a glance. */
const FOLD_GROUP_SIZE = 4;
const FOLD_GRAPH_SIZE = 16;

const groupId = (group: string) => `group:${group}`;

/** The groups that start folded: the large ones, and only when the whole graph would not read at a glance. */
export function initiallyFolded(graph: PassGraph): Set<string> {
  if (graph.nodes.length <= FOLD_GRAPH_SIZE) return new Set();
  const sizes = new Map<string, number>();
  for (const node of graph.nodes) if (node.group) sizes.set(node.group, (sizes.get(node.group) ?? 0) + 1);
  return new Set([...sizes].flatMap(([group, size]) => (size >= FOLD_GROUP_SIZE ? [group] : [])));
}

/**
 * The graph with each folded group drawn as one node. Edges inside a group drop out; edges into or out of it merge,
 * and a merged edge is observed when any edge it stands for is.
 */
export function foldGroups(
  graph: PassGraph,
  folded: ReadonlySet<string>,
): { nodes: VisibleNode[]; edges: PassGraphEdge[] } {
  const visibleId = new Map<string, string>();
  const nodes: VisibleNode[] = [];
  const groups = new Map<string, VisibleNode & { members: number }>();
  for (const node of graph.nodes) {
    if (!node.group || !folded.has(node.group)) {
      visibleId.set(node.id, node.id);
      nodes.push(node);
      continue;
    }
    const id = groupId(node.group);
    visibleId.set(node.id, id);
    const group = groups.get(id);
    if (group) {
      group.members += 1;
      if (node.basis === 'observed') group.basis = 'observed';
    } else {
      const created = { id, label: node.group, group: node.group, basis: node.basis, members: 1 };
      groups.set(id, created);
      nodes.push(created);
    }
  }
  const merged = new Map<string, PassGraphEdge>();
  for (const edge of graph.edges) {
    const from = visibleId.get(edge.from)!;
    const to = visibleId.get(edge.to)!;
    if (from === to) continue;
    const key = `${from}\u0000${to}`;
    const current = merged.get(key);
    if (!current) merged.set(key, { from, to, basis: edge.basis });
    else if (edge.basis === 'observed') current.basis = 'observed';
  }
  return { nodes, edges: [...merged.values()] };
}

/** The edges a depth-first walk in node order closes a cycle with; layering reads them reversed. */
function backEdges(nodes: readonly VisibleNode[], edges: readonly PassGraphEdge[]): Set<PassGraphEdge> {
  const outgoing = new Map(nodes.map((node) => [node.id, [] as PassGraphEdge[]]));
  for (const edge of edges) outgoing.get(edge.from)!.push(edge);
  const state = new Map<string, 'open' | 'done'>();
  const back = new Set<PassGraphEdge>();
  const visit = (id: string) => {
    state.set(id, 'open');
    for (const edge of outgoing.get(id)!) {
      const next = state.get(edge.to);
      if (next === 'open') back.add(edge);
      else if (!next) visit(edge.to);
    }
    state.set(id, 'done');
  };
  for (const node of nodes) if (!state.has(node.id)) visit(node.id);
  return back;
}

/** Longest-path layers: a source sits in layer 0, every other node one past its deepest predecessor. */
function longestPathLayers(nodes: readonly VisibleNode[], forward: readonly PassGraphEdge[]): Map<string, number> {
  const incoming = new Map(nodes.map((node) => [node.id, 0]));
  const outgoing = new Map(nodes.map((node) => [node.id, [] as string[]]));
  for (const edge of forward) {
    incoming.set(edge.to, incoming.get(edge.to)! + 1);
    outgoing.get(edge.from)!.push(edge.to);
  }
  const layer = new Map(nodes.map((node) => [node.id, 0]));
  const ready = nodes.filter((node) => incoming.get(node.id) === 0).map((node) => node.id);
  while (ready.length) {
    const id = ready.shift()!;
    for (const next of outgoing.get(id)!) {
      layer.set(next, Math.max(layer.get(next)!, layer.get(id)! + 1));
      const left = incoming.get(next)! - 1;
      incoming.set(next, left);
      if (left === 0) ready.push(next);
    }
  }
  return layer;
}

/** Orders each layer by its nodes' mean neighbour position, sweeping down then up; ties keep the authored order. */
function barycenterOrder(layers: string[][], forward: readonly PassGraphEdge[]): void {
  const predecessors = new Map<string, string[]>();
  const successors = new Map<string, string[]>();
  for (const edge of forward) {
    predecessors.set(edge.to, [...(predecessors.get(edge.to) ?? []), edge.from]);
    successors.set(edge.from, [...(successors.get(edge.from) ?? []), edge.to]);
  }
  const position = new Map<string, number>();
  const index = (layer: readonly string[]) => layer.forEach((id, at) => position.set(id, at));
  layers.forEach(index);
  const reorder = (layer: string[], neighbours: Map<string, string[]>) => {
    const weight = new Map(
      layer.map((id, at) => {
        const around = neighbours.get(id) ?? [];
        return [id, around.length ? around.reduce((sum, other) => sum + position.get(other)!, 0) / around.length : at];
      }),
    );
    layer.sort((a, b) => weight.get(a)! - weight.get(b)! || position.get(a)! - position.get(b)!);
    index(layer);
  };
  for (let sweep = 0; sweep < BARYCENTER_SWEEPS; sweep += 1) {
    for (let at = 1; at < layers.length; at += 1) reorder(layers[at]!, predecessors);
    for (let at = layers.length - 2; at >= 0; at -= 1) reorder(layers[at]!, successors);
  }
}

function edgePath(from: PlacedNode, to: PlacedNode, back: boolean, bottom: number): string {
  const startX = from.x + NODE_WIDTH;
  const startY = from.y + NODE_HEIGHT / 2;
  const endX = to.x;
  const endY = to.y + NODE_HEIGHT / 2;
  if (!back) {
    const bend = Math.max(COLUMN_GAP / 2, (endX - startX) / 2);
    return `M${startX},${startY} C${startX + bend},${startY} ${endX - bend},${endY} ${endX},${endY}`;
  }
  const below = bottom + ROW_GAP;
  return `M${startX},${startY} C${startX + COLUMN_GAP},${startY} ${startX + COLUMN_GAP},${below} ${startX},${below} L${endX},${below} C${endX - COLUMN_GAP},${below} ${endX - COLUMN_GAP},${endY} ${endX},${endY}`;
}

/** Places the visible graph left to right: one column per layer, each column centred on the tallest. */
export function passGraphLayout(nodes: readonly VisibleNode[], edges: readonly PassGraphEdge[]): PassGraphLayout {
  const back = backEdges(nodes, edges);
  const forward = edges.map((edge) => (back.has(edge) ? { ...edge, from: edge.to, to: edge.from } : edge));
  const layerOf = longestPathLayers(nodes, forward);
  const layers: string[][] = [];
  for (const node of nodes) (layers[layerOf.get(node.id)!] ??= []).push(node.id);
  barycenterOrder(layers, forward);

  const tallest = Math.max(...layers.map((layer) => layer.length));
  const columnHeight = (count: number) => count * NODE_HEIGHT + (count - 1) * ROW_GAP;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const placed = new Map<string, PlacedNode>();
  layers.forEach((layer, at) => {
    const top = PADDING + (columnHeight(tallest) - columnHeight(layer.length)) / 2;
    layer.forEach((id, row) => {
      placed.set(id, {
        ...byId.get(id)!,
        layer: at,
        x: PADDING + at * (NODE_WIDTH + COLUMN_GAP),
        y: top + row * (NODE_HEIGHT + ROW_GAP),
      });
    });
  });
  const contentBottom = PADDING + columnHeight(tallest);
  const loops = edges.some((edge) => back.has(edge));
  return {
    width: PADDING * 2 + layers.length * NODE_WIDTH + (layers.length - 1) * COLUMN_GAP,
    height: contentBottom + PADDING + (loops ? ROW_GAP * 2 : 0),
    nodes: nodes.map((node) => placed.get(node.id)!),
    edges: edges.map((edge) => ({
      ...edge,
      back: back.has(edge),
      path: edgePath(placed.get(edge.from)!, placed.get(edge.to)!, back.has(edge), contentBottom),
    })),
  };
}

/** What feeds a node and what it feeds, following edges each way from it; the node itself is in both. */
export function lineage(
  edges: readonly PassGraphEdge[],
  id: string,
): { upstream: Set<string>; downstream: Set<string> } {
  const walk = (next: (edge: PassGraphEdge) => [string, string]) => {
    const reached = new Set([id]);
    const queue = [id];
    while (queue.length) {
      const current = queue.shift()!;
      for (const edge of edges) {
        const [here, there] = next(edge);
        if (here === current && !reached.has(there)) {
          reached.add(there);
          queue.push(there);
        }
      }
    }
    return reached;
  };
  return {
    upstream: walk((edge) => [edge.to, edge.from]),
    downstream: walk((edge) => [edge.from, edge.to]),
  };
}
