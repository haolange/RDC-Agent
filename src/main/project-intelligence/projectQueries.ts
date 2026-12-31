/** What the index says the project contains, and search over its paths and facts. */

import {
  missingFromIndex,
  PROJECT_FILE_KINDS,
  type ProjectFileKind,
  type ProjectIndex,
  type ProjectSymbolType,
} from './projectIndexSchema';

const LIST_LIMIT = 30;

export interface ProjectOverview {
  counts: Record<ProjectFileKind, number>;
  gpuLabels: number;
  builds: { system: string; path: string }[];
  documents: { path: string; title?: string }[];
  shaderDirectories: { path: string; files: number }[];
  /** Sizes of the three lists above before they were cut to their limit. */
  totals: { builds: number; documents: number; shaderDirectories: number };
  skipped: ProjectIndex['skipped'];
  partial: boolean;
  /** What a partial index left out; empty when it is complete. */
  missing: string[];
}

const directoryOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/'))) || '.';
/** Shallower paths first: a project's own entry points sit above those of its vendored parts. */
const depthOrder = (left: { path: string }, right: { path: string }) =>
  left.path.split('/').length - right.path.split('/').length || (left.path < right.path ? -1 : 1);

export function projectOverview(index: ProjectIndex): ProjectOverview {
  const counts = Object.fromEntries(PROJECT_FILE_KINDS.map((kind) => [kind, 0])) as Record<ProjectFileKind, number>;
  const builds: ProjectOverview['builds'] = [];
  const documents: ProjectOverview['documents'] = [];
  const shaderDirectories = new Map<string, number>();
  let gpuLabels = 0;
  for (const file of index.files) {
    counts[file.kind] += 1;
    gpuLabels += file.symbols.filter((symbol) => symbol.type === 'label').length;
    if (file.kind === 'build') {
      builds.push({ system: file.symbols.find((symbol) => symbol.type === 'build')?.name ?? 'other', path: file.path });
    } else if (file.kind === 'doc' || file.kind === 'skill') {
      const title = file.symbols.find((symbol) => symbol.type === 'title')?.name;
      documents.push({ path: file.path, ...(title ? { title } : {}) });
    } else if (file.kind === 'shader') {
      const directory = directoryOf(file.path);
      shaderDirectories.set(directory, (shaderDirectories.get(directory) ?? 0) + 1);
    }
  }
  const directories = [...shaderDirectories]
    .map(([path, files]) => ({ path, files }))
    .sort((left, right) => right.files - left.files || (left.path < right.path ? -1 : 1));
  return {
    counts,
    gpuLabels,
    builds: builds.sort(depthOrder).slice(0, LIST_LIMIT),
    documents: documents.sort(depthOrder).slice(0, LIST_LIMIT),
    shaderDirectories: directories.slice(0, LIST_LIMIT),
    totals: { builds: builds.length, documents: documents.length, shaderDirectories: directories.length },
    skipped: index.skipped,
    partial: missingFromIndex(index.skipped).length > 0,
    missing: missingFromIndex(index.skipped),
  };
}

export interface ProjectFindHit {
  path: string;
  kind: ProjectFileKind;
  line?: number;
  type?: ProjectSymbolType;
  name?: string;
}

/** Every term must appear in the fact's name or in its file's path, and at least one in the name itself. */
export function findInProject(
  index: ProjectIndex,
  input: { query: string; kind?: ProjectFileKind; offset: number; limit: number },
): { hits: ProjectFindHit[]; total: number; partial: boolean; missing: string[] } {
  const terms = input.query.toLowerCase().split(/\s+/).filter(Boolean);
  const scored: { hit: ProjectFindHit; rank: number }[] = [];
  for (const file of index.files) {
    if (input.kind && file.kind !== input.kind) continue;
    const path = file.path.toLowerCase();
    if (terms.every((term) => path.includes(term))) {
      scored.push({ hit: { path: file.path, kind: file.kind }, rank: 1 });
    }
    for (const symbol of file.symbols) {
      if (symbol.type === 'build') continue;
      const name = symbol.name.toLowerCase();
      if (!terms.some((term) => name.includes(term))) continue;
      if (!terms.every((term) => name.includes(term) || path.includes(term))) continue;
      const hit = { path: file.path, kind: file.kind, line: symbol.line, type: symbol.type, name: symbol.name };
      scored.push({ hit, rank: name === terms.join(' ') ? 0 : 2 });
    }
  }
  scored.sort((left, right) => left.rank - right.rank);
  const missing = missingFromIndex(index.skipped);
  return {
    partial: missing.length > 0,
    missing,
    hits: scored.slice(input.offset, input.offset + input.limit).map((entry) => entry.hit),
    total: scored.length,
  };
}

/** A short statement for the turn context, or null when the project has no shader or GPU debug label. */
export function projectContextSummary(index: ProjectIndex): string | null {
  const overview = projectOverview(index);
  if (overview.counts.shader === 0 && overview.gpuLabels === 0) return null;
  const directories = overview.shaderDirectories
    .slice(0, 3)
    .map((directory) => `${directory.path} (${directory.files})`);
  const systems = [...new Set(overview.builds.map((build) => build.system))].slice(0, 4);
  return [
    'Project source index:',
    `- ${overview.counts.shader} shader files, ${overview.counts.source} source files, ${overview.gpuLabels} GPU debug labels, ${overview.counts.doc + overview.counts.skill} documents${overview.partial ? ' (partial: some files were left out)' : ''}.`,
    ...(directories.length ? [`- Shader directories: ${directories.join(', ').slice(0, 240)}.`] : []),
    ...(systems.length ? [`- Build: ${systems.join(', ')}.`] : []),
    'Use project_map to locate a captured shader, pass or marker in this source (action locate), or to search it (find).',
  ].join('\n');
}
