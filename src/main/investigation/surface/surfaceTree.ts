import { surfaceChildren } from '@shared/types/surface';
import { textPlaceholders } from '@shared/utils/surfaceText';
import type { SurfaceComponent, SurfaceSpec } from '@shared/types/surfaceSpec';

function placeholderIssues(component: Extract<SurfaceComponent, { type: 'text' }>): string[] {
  const named = textPlaceholders(component.markdown);
  const given = new Set(Object.keys(component.values ?? {}));
  return [
    ...[...named].filter((name) => !given.has(name)).map((name) => `{${name}} has no entry in values`),
    ...[...given].filter((name) => !named.has(name)).map((name) => `values.${name} is not used in markdown`),
  ].map((reason) => `components/${component.id}: ${reason}`);
}

/**
 * What keeps a component list from being one tree: a missing root or child, a component laid out twice or never, a
 * branch deeper than `maxDepth` (the root is depth 1), or a text whose placeholders and values disagree. A cycle
 * cannot be reached from the root, which has no parent, so it reads as unreachable. Every issue is listed.
 */
export function surfaceTreeIssues(spec: SurfaceSpec, maxDepth: number): string[] {
  const issues: string[] = [];
  const byId = new Map<string, SurfaceComponent>();
  for (const component of spec.components) {
    if (byId.has(component.id)) issues.push(`components/${component.id}: the id is used twice`);
    else byId.set(component.id, component);
  }
  if (!byId.has(spec.root)) issues.push(`root: ${spec.root} is not one of the components`);
  const parents = new Map<string, string[]>();
  for (const component of byId.values()) {
    for (const child of surfaceChildren(component)) {
      if (!byId.has(child)) issues.push(`components/${component.id}: child ${child} is not one of the components`);
      else parents.set(child, [...(parents.get(child) ?? []), component.id]);
    }
  }
  for (const [id, laidOutBy] of parents) {
    if (id === spec.root) issues.push(`components/${id}: the root cannot be laid out by ${laidOutBy.join(', ')}`);
    else if (laidOutBy.length > 1)
      issues.push(`components/${id}: laid out by ${laidOutBy.join(', ')}; a component has one parent`);
  }
  const depth = new Map<string, number>();
  const visit = (id: string, level: number) => {
    if (depth.has(id) || !byId.has(id)) return;
    depth.set(id, level);
    if (level === maxDepth + 1)
      issues.push(`components/${id}: nested ${level} deep; this surface nests at most ${maxDepth}`);
    for (const child of surfaceChildren(byId.get(id)!)) visit(child, level + 1);
  };
  visit(spec.root, 1);
  for (const id of byId.keys())
    if (!depth.has(id)) issues.push(`components/${id}: not reachable from the root ${spec.root}`);
  for (const component of byId.values()) if (component.type === 'text') issues.push(...placeholderIssues(component));
  return issues;
}
