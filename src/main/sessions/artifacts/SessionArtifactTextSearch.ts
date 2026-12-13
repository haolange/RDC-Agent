import { SessionArtifactError } from './sessionArtifactContract';

export const ARTIFACT_TEXT_SEARCH_MAX_MATCHES = 64;
/** Excerpts kept per literal and file when one call searches several literals or files. */
export const ARTIFACT_SEARCH_GROUP_MATCHES = 5;
/** A bound on malformed input only; the report's byte budget limits what one call returns and names the rest. */
export const ARTIFACT_SEARCH_MAX_LITERALS = 32;
export const ARTIFACT_SEARCH_MAX_CONTEXT_LINES = 20;
const CONTEXT_LINE_CHARS = 200;
const GROUP_FOLLOWING_CONTEXT = 120;

export interface ArtifactTextSearch {
  query: string;
  totalMatches: number;
  returnedMatches: number;
}
export interface ArtifactSearchMatch {
  line: number;
  column: number;
  excerpt: string;
  excerptColumn: number;
  /** Lines before and after the matching line, only when contextLines was asked for. */
  before?: string[];
  after?: string[];
}
/** The matches of one literal in one text. */
export interface ArtifactSearchGroup {
  query: string;
  totalMatches: number;
  matches: ArtifactSearchMatch[];
}
interface Cursor {
  offset: number;
  column: number;
}

function assertLiteral(query: string): void {
  if (
    typeof query !== 'string' ||
    query.length === 0 ||
    query.length > 256 ||
    /[\r\n]/.test(query) ||
    Buffer.from(query, 'utf8').toString('utf8') !== query
  ) {
    throw new SessionArtifactError(
      'ARTIFACT_URI_INVALID',
      'Search must be a nonempty single-line literal of at most 256 UTF-16 characters.',
    );
  }
}

const clipLine = (line: string): string =>
  line.length > CONTEXT_LINE_CHARS ? `${line.slice(0, CONTEXT_LINE_CHARS)}…` : line;

interface ScanOptions {
  contextLines: number;
  followingContext: number;
  matchLimit: number;
  /** Whether a match at this position counts, e.g. is at or after a paging cursor. */
  keep: (line: number, column: number) => boolean;
}

/** Every non-overlapping match of the literal; the first `matchLimit` kept ones carry excerpts. */
function scanMatches(lines: readonly string[], query: string, options: ScanOptions) {
  const matches: ArtifactSearchMatch[] = [];
  let totalMatches = 0;
  let afterCursor = 0;
  let next: Cursor | undefined;
  for (const [index, line] of lines.entries()) {
    let column = line.indexOf(query);
    while (column !== -1) {
      totalMatches += 1;
      if (options.keep(index + 1, column)) {
        afterCursor += 1;
        if (matches.length < options.matchLimit) {
          let start = Math.max(0, column - 40);
          let end = Math.min(line.length, column + query.length + options.followingContext);
          if (/[\uDC00-\uDFFF]/.test(line[start] ?? '')) start -= 1;
          if (/[\uDC00-\uDFFF]/.test(line[end] ?? '')) end -= 1;
          matches.push({
            line: index + 1,
            column,
            excerpt: line.slice(start, end),
            excerptColumn: start,
            ...(options.contextLines > 0
              ? {
                  before: lines.slice(Math.max(0, index - options.contextLines), index).map(clipLine),
                  after: lines.slice(index + 1, index + 1 + options.contextLines).map(clipLine),
                }
              : {}),
          });
        } else if (!next) next = { offset: index + 1, column };
      }
      column = line.indexOf(query, column + query.length);
    }
  }
  return { matches, totalMatches, afterCursor, next };
}

/** Literal data search, never regex/code execution; counts the whole selected bounded text. */
export function searchArtifactText(
  text: string,
  query: string,
  cursor: Cursor,
  limit: number,
  maxBytes: number,
  contextLines = 0,
) {
  assertLiteral(query);
  // Keep useful surrounding data for long, single-line structured results while
  // leaving room for JSON escaping, metadata, and small caller byte limits.
  const followingContext = Math.max(80, Math.min(1024, Math.floor((maxBytes - 1024) / 6)));
  const scanned = scanMatches(text.split('\n'), query, {
    contextLines,
    followingContext,
    matchLimit: Math.min(limit, ARTIFACT_TEXT_SEARCH_MAX_MATCHES),
    keep: (line, column) => line > cursor.offset || (line === cursor.offset && column >= cursor.column),
  });
  const { matches, totalMatches, afterCursor } = scanned;
  let { next } = scanned;
  const render = () => JSON.stringify({ query, totalMatches, afterCursor, matches, ...(next ? { next } : {}) });
  let body = render();
  while (matches.length > 1 && Buffer.byteLength(body) > maxBytes) {
    const removed = matches.pop()!;
    next = { offset: removed.line, column: removed.column };
    body = render();
  }
  // A single match too long for the page keeps the match and as much following context as fits.
  const only = matches[0];
  while (only && Buffer.byteLength(body) > maxBytes && only.excerpt.length > query.length + 40) {
    only.excerpt = only.excerpt.slice(0, Math.max(query.length + 40, Math.floor(only.excerpt.length / 2)));
    body = render();
  }
  return {
    text: body,
    next,
    search: { query, totalMatches, returnedMatches: matches.length } satisfies ArtifactTextSearch,
  };
}

/** Several literals over one text in a single pass of results; no cursor, each group keeps a few excerpts. */
function searchArtifactLiterals(
  text: string,
  queries: readonly string[],
  contextLines: number,
  perGroup: number,
): ArtifactSearchGroup[] {
  const lines = text.split('\n');
  return queries.map((query) => {
    assertLiteral(query);
    const { matches, totalMatches } = scanMatches(lines, query, {
      contextLines,
      followingContext: GROUP_FOLLOWING_CONTEXT,
      matchLimit: perGroup,
      keep: () => true,
    });
    return { query, totalMatches, matches };
  });
}

export interface ArtifactSearchSelection {
  text: string;
  next?: Cursor;
  search?: ArtifactTextSearch;
  searchGroups?: ArtifactSearchGroup[];
}

/**
 * One literal pages by cursor as before; several return their groups for the caller to report. `asked.limit` is what
 * the caller gave, `window.limit` what it resolved to.
 */
export function selectArtifactSearch(
  text: string,
  search: string | readonly string[],
  asked: { contextLines?: number; limit?: number },
  window: { cursor: Cursor; limit: number; maxBytes: number },
): ArtifactSearchSelection {
  if (typeof search === 'string')
    return searchArtifactText(text, search, window.cursor, window.limit, window.maxBytes, asked.contextLines);
  const perGroup =
    asked.limit === undefined
      ? ARTIFACT_SEARCH_GROUP_MATCHES
      : Math.min(window.limit, ARTIFACT_TEXT_SEARCH_MAX_MATCHES);
  return { text: '', searchGroups: searchArtifactLiterals(text, search, asked.contextLines ?? 0, perGroup) };
}

export interface ArtifactSearchFileResult {
  uri: string;
  hash: string;
  /** Provenance lines for this file, e.g. its resolved pointer. */
  notes: string[];
  groups: ArtifactSearchGroup[];
}

const SEARCH_REPORT_RESERVE_BYTES = 1500;
const SEARCH_REPORT_MAX_LISTED_OMISSIONS = 12;

/** Params a model can copy to page one literal of one file with the single-search cursor. */
const pagingParams = (uri: string, query: string): string => JSON.stringify({ uri, search: query });

function describeGroup(uri: string, group: ArtifactSearchGroup): string[] {
  if (group.totalMatches === 0) return [`0 matches: ${JSON.stringify(group.query)} in ${uri}`];
  const lines = [
    `${JSON.stringify(group.query)} in ${uri}: ${group.totalMatches} matches` +
      (group.matches.length < group.totalMatches ? ` (showing ${group.matches.length})` : ''),
  ];
  for (const match of group.matches) {
    for (const [offset, text] of (match.before ?? []).entries())
      lines.push(`  L${match.line - (match.before?.length ?? 0) + offset}  ${text}`);
    lines.push(`  L${match.line}:${match.column + 1}  ${match.excerpt}`);
    for (const [offset, text] of (match.after ?? []).entries()) lines.push(`  L${match.line + 1 + offset}  ${text}`);
  }
  if (group.matches.length < group.totalMatches)
    lines.push(`  more matches: search one file and one literal to page them, ${pagingParams(uri, group.query)}`);
  return lines;
}

/**
 * The grouped report of a multi-literal or multi-file search: file, then literal, with every zero-hit combination
 * named. A group that does not fit the byte budget is left out and listed with the params that search it alone.
 */
export function formatArtifactSearchReport(files: readonly ArtifactSearchFileResult[], maxBytes: number) {
  const budget = Math.max(0, maxBytes - SEARCH_REPORT_RESERVE_BYTES);
  const lines: string[] = [];
  const omitted: Array<{ uri: string; query: string }> = [];
  let used = 0;
  const push = (block: readonly string[]): boolean => {
    const size = Buffer.byteLength(block.join('\n')) + 1;
    if (used + size > budget) return false;
    used += size;
    lines.push(...block);
    return true;
  };
  for (const file of files) {
    let headed = false;
    for (const group of file.groups) {
      const block = [
        ...(headed ? [] : [`## ${file.uri} sha256=${file.hash}`, ...file.notes]),
        ...describeGroup(file.uri, group),
      ];
      if (omitted.length === 0 && push(block)) headed = true;
      else omitted.push({ uri: file.uri, query: group.query });
    }
  }
  if (omitted.length > 0) {
    lines.push(`Truncated to the byte budget; ${omitted.length} groups not shown:`);
    for (const entry of omitted.slice(0, SEARCH_REPORT_MAX_LISTED_OMISSIONS))
      lines.push(
        `  ${JSON.stringify(entry.query)} in ${entry.uri}: search it alone with ${pagingParams(entry.uri, entry.query)}`,
      );
    if (omitted.length > SEARCH_REPORT_MAX_LISTED_OMISSIONS)
      lines.push(`  … and ${omitted.length - SEARCH_REPORT_MAX_LISTED_OMISSIONS} more groups`);
  }
  return { text: lines.join('\n'), truncated: omitted.length > 0 };
}
