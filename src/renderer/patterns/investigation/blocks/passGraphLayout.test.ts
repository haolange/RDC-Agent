import { describe, expect, it } from 'vitest';
import { foldGroups, initiallyFolded, lineage, passGraphLayout, type PassGraph } from './passGraphLayout';

const node = (id: string, group?: string) => ({
  id,
  label: id,
  basis: 'observed' as const,
  ...(group ? { group } : {}),
});
const edge = (from: string, to: string, basis: 'observed' | 'inferred' = 'observed') => ({ from, to, basis });

describe('pass graph layout', () => {
  it('layers each pass one past its deepest input and reads a cycle as a back edge', () => {
    const nodes = ['depth', 'shadow', 'gbuffer', 'light', 'post'].map((id) => node(id));
    const edges = [
      edge('depth', 'gbuffer'),
      edge('shadow', 'light'),
      edge('gbuffer', 'light'),
      edge('depth', 'post'),
      edge('light', 'post'),
      edge('post', 'depth', 'inferred'),
    ];
    const layout = passGraphLayout(nodes, edges);
    const layer = Object.fromEntries(layout.nodes.map((placed) => [placed.id, placed.layer]));
    expect(layer).toEqual({ depth: 0, shadow: 0, gbuffer: 1, light: 2, post: 3 });
    expect(layout.edges.filter((placed) => placed.back).map((placed) => `${placed.from}>${placed.to}`)).toEqual([
      'post>depth',
    ]);
    const ys = layout.nodes.map((placed) => placed.y + 32);
    expect(Math.max(...ys)).toBeLessThan(layout.height);
  });

  it('folds a large group into one node whose merged edges are observed when any edge it stands for is', () => {
    const graph: PassGraph = {
      nodes: [
        node('frame'),
        ...['a', 'b', 'c', 'd'].map((id) => node(`bloom-${id}`, 'Bloom')),
        ...Array.from({ length: 12 }, (_, index) => node(`p${index}`)),
      ],
      edges: [edge('frame', 'bloom-a', 'inferred'), edge('frame', 'bloom-b'), edge('bloom-a', 'bloom-b')],
    };
    const folded = initiallyFolded(graph);
    expect([...folded]).toEqual(['Bloom']);
    const visible = foldGroups(graph, folded);
    expect(visible.nodes.find((item) => item.id === 'group:Bloom')).toMatchObject({ members: 4 });
    expect(visible.edges).toEqual([edge('frame', 'group:Bloom', 'observed')]);
  });

  it('traces what feeds a pass and what it feeds', () => {
    const edges = [edge('a', 'b'), edge('b', 'c'), edge('x', 'c'), edge('c', 'd')];
    const { upstream, downstream } = lineage(edges, 'c');
    expect([...upstream].sort()).toEqual(['a', 'b', 'c', 'x']);
    expect([...downstream].sort()).toEqual(['c', 'd']);
  });
});
