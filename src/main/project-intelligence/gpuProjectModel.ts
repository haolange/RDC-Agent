/**
 * Maps what a capture says about a shader or pass to files of the project. The certainty scale is GPU Tool's:
 * `exact` the embedded source content is the file's content; `derived` one file alone matches a debug file name, or an
 * entry point together with resource names; `inferred` several or partial matches; `unresolved` no match, no guess.
 */

import {
  missingFromIndex,
  sourceTextSha256,
  type ProjectFileEntry,
  type ProjectIndex,
  type ProjectIndexSkipped,
  type ProjectSymbol,
  type ProjectSymbolType,
} from './projectIndexSchema';

export type LocateCertainty = 'exact' | 'derived' | 'inferred' | 'unresolved';

export interface LocateQuery {
  entryPoint?: string;
  /** Debug source file names or paths the capture records. */
  debugFiles?: string[];
  /** SHA-256 of each embedded source file. */
  sourceHashes?: string[];
  /** Each embedded source file, verbatim. */
  sourceTexts?: string[];
  resourceNames?: string[];
  passNames?: string[];
}

export interface LocateCandidate {
  path: string;
  line?: number;
  certainty: Exclude<LocateCertainty, 'unresolved'>;
  evidence: string[];
}

export interface LocateResult {
  certainty: LocateCertainty;
  candidates: LocateCandidate[];
  total: number;
  notes: string[];
  /** The index left out files or facts, so a match may be missing from this answer. */
  partial: boolean;
}

interface Match {
  file: ProjectFileEntry;
  hash: boolean;
  /** How many trailing segments of a debug file path the file path shares; 0 when the names differ. */
  debugDepth: number;
  entry?: ProjectSymbol;
  resources: ProjectSymbol[];
  passes: ProjectSymbol[];
}

const PASS_TYPES: ReadonlySet<ProjectSymbolType> = new Set(['pass', 'shader-name', 'label']);

const segments = (value: string) =>
  value
    .toLowerCase()
    .split(/[\\/]+/)
    .filter(Boolean);

function sharedSuffix(left: readonly string[], right: readonly string[]): number {
  let count = 0;
  while (count < left.length && count < right.length && left.at(-1 - count) === right.at(-1 - count)) count += 1;
  return count;
}

function matchFile(file: ProjectFileEntry, query: LocateQuery, textHashes: readonly string[]): Match {
  const resources = new Set(query.resourceNames ?? []);
  const passes = new Set((query.passNames ?? []).map((name) => name.toLowerCase()));
  const isShader = file.kind === 'shader';
  const named = (types: ReadonlySet<ProjectSymbolType>, test: (name: string) => boolean) =>
    file.symbols.filter((symbol) => types.has(symbol.type) && test(symbol.name));
  const entries = isShader ? named(new Set(['entry', 'function']), (name) => name === query.entryPoint) : [];
  const path = segments(file.path);
  return {
    file,
    hash: query.sourceHashes?.includes(file.sha256) || textHashes.includes(file.textSha256),
    debugDepth: Math.max(0, ...(query.debugFiles ?? []).map((debug) => sharedSuffix(path, segments(debug)))),
    entry: entries.find((symbol) => symbol.type === 'entry') ?? entries[0],
    resources: isShader ? named(new Set(['resource']), (name) => resources.has(name)) : [],
    passes: named(PASS_TYPES, (name) => passes.has(name.toLowerCase())),
  };
}

const matches = (match: Match) =>
  match.hash || match.debugDepth > 0 || !!match.entry || match.resources.length > 0 || match.passes.length > 0;

const score = (match: Match) =>
  (match.hash ? 1000 : 0) +
  (match.debugDepth > 0 ? 100 + match.debugDepth : 0) +
  (match.entry ? (match.entry.type === 'entry' ? 30 : 25) : 0) +
  Math.min(match.resources.length, 8) * 5 +
  match.passes.length * 10;

/** The only element that passes, or none when zero or several do. */
function only(list: readonly Match[], test: (match: Match) => boolean): Match | undefined {
  const passing = list.filter(test);
  return passing.length === 1 ? passing[0] : undefined;
}

interface Decision {
  match: Match;
  certainty: 'exact' | 'derived';
  /** Decided by entry point and resources, which a file with truncated facts may also have. */
  bySymbols?: boolean;
}

/** The one file the strongest evidence singles out. A tie at any level leaves it undecided. */
function decide(found: readonly Match[]): Decision | null {
  if (found.some((match) => match.hash)) {
    const exact = only(found, (match) => match.hash);
    return exact ? { match: exact, certainty: 'exact' } : null;
  }
  const depth = Math.max(0, ...found.map((match) => match.debugDepth));
  const byName = depth > 0 ? only(found, (match) => match.debugDepth === depth) : undefined;
  const bySymbols = only(found, (match) => !!match.entry && match.resources.length > 0);
  // A debug name that several files share, or that disagrees with the symbols, decides nothing.
  if (byName && bySymbols && byName !== bySymbols) return null;
  if (byName) return { match: byName, certainty: 'derived' };
  if (bySymbols && depth === 0) return { match: bySymbols, certainty: 'derived', bySymbols: true };
  return null;
}

function describe(match: Match): { evidence: string[]; line?: number } {
  const evidence: string[] = [];
  if (match.hash) evidence.push('embedded source equals the file content');
  if (match.debugDepth > 0) evidence.push(`debug file name (${match.debugDepth} trailing path segment(s))`);
  if (match.entry) evidence.push(`entry point ${match.entry.name} (line ${match.entry.line})`);
  if (match.resources.length) evidence.push(`resources ${match.resources.map((symbol) => symbol.name).join(', ')}`);
  for (const pass of match.passes) evidence.push(`${pass.type} "${pass.name}" (line ${pass.line})`);
  const line = match.entry?.line ?? match.passes[0]?.line ?? match.resources[0]?.line;
  return { evidence, ...(line ? { line } : {}) };
}

/** Whether a file left out of the index could be a second candidate for what decided a `derived` match. */
function couldBeContested({ match, bySymbols }: Decision, skipped: ProjectIndexSkipped): boolean {
  const left = (kind: ProjectFileEntry['kind']) => (skipped.overFileLimit[kind] ?? 0) + (skipped.unread[kind] ?? 0) > 0;
  return (
    skipped.walkLimitReached ||
    skipped.unlisted > 0 ||
    left('shader') ||
    left(match.file.kind) ||
    (!!bySymbols && (skipped.cappedFacts.shader ?? 0) > 0)
  );
}

export function locateInProject(index: ProjectIndex, query: LocateQuery, limit = 10): LocateResult {
  const textHashes = (query.sourceTexts ?? []).map(sourceTextSha256);
  const found = index.files
    .filter((file) => file.kind === 'shader' || file.kind === 'source' || file.kind === 'build')
    .map((file) => matchFile(file, query, textHashes))
    .filter(matches)
    .sort((left, right) => score(right) - score(left) || (left.file.path < right.file.path ? -1 : 1));
  let decided = decide(found);
  const missing = missingFromIndex(index.skipped);
  const notes = missing.length
    ? [`partial index: ${missing.join('; ')}. A match may be missing and uniqueness is not established.`]
    : [];
  if (decided?.certainty === 'derived' && couldBeContested(decided, index.skipped)) decided = null;
  const ordered = decided ? [decided.match, ...found.filter((match) => match !== decided.match)] : found;
  const candidates = ordered.slice(0, limit).map((match): LocateCandidate => {
    const { evidence, line } = describe(match);
    const certainty = match === decided?.match ? decided.certainty : 'inferred';
    return { path: match.file.path, ...(line ? { line } : {}), certainty, evidence };
  });
  const certainty = candidates[0]?.certainty ?? 'unresolved';
  return { certainty, candidates, total: found.length, notes, partial: missing.length > 0 };
}
