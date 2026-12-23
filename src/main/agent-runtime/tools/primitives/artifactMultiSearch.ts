import { AppError } from '@shared/errors/appError';
import { ARTIFACT_TOOL_PAGE_BYTES, SessionArtifactError } from '../../../sessions/artifacts/sessionArtifactContract';
import {
  recordDelegatedContentRead,
  resolveDelegatedArtifactRead,
} from '../../../sessions/artifacts/DelegatedArtifactAccess';
import { describeMultilineFields } from '../../../sessions/artifacts/SessionArtifactJsonInspection';
import { artifactPage, type SessionArtifactPage } from '../../../sessions/artifacts/sessionArtifactPage';
import { sessionArtifactResolver } from '../../../sessions/artifacts/SessionArtifactResolver';
import {
  ARTIFACT_SEARCH_MAX_CONTEXT_LINES,
  ARTIFACT_SEARCH_MAX_LITERALS,
  formatArtifactSearchReport,
  type ArtifactSearchFileResult,
  type ArtifactSearchGroup,
  type ArtifactTextSearch,
} from '../../../sessions/artifacts/SessionArtifactTextSearch';

export const ARTIFACT_SEARCH_MAX_FILES = 12;

export interface ArtifactSearchParams {
  uri: string;
  refs?: string[];
  search?: string | string[];
  contextLines?: number;
  expectedHash?: string;
  textPointer?: string;
  limit?: number;
  offset?: number;
  column?: number;
  region?: unknown;
  includeRecordedRequest?: boolean;
  includeRecordedOperationIndex?: boolean;
}

export interface MultiSearchOutput {
  header: string;
  body: string;
  truncated: boolean;
  primary: { uri: string; mimeType: string; hash: string; bytes: number };
  files: Array<{ uri: string; hash: string; groups: ArtifactTextSearch[] }>;
}

/** The first of these the caller supplied. */
const supplied = (...entries: Array<[string, unknown]>): string | undefined =>
  entries.find(([, value]) => value !== undefined)?.[0];

const invalid = (message: string) => new SessionArtifactError('ARTIFACT_REQUEST_UNAVAILABLE', message);

/** The literals of a search, validated once at the tool boundary; a lone literal stays the single-search form. */
function searchLiterals(search: string | string[] | undefined, refs: readonly string[] | undefined) {
  if (search === undefined) {
    if (refs !== undefined) throw invalid('refs searches several artifacts and needs search.');
    return undefined;
  }
  const literals = typeof search === 'string' ? [search] : search;
  if (literals.length < 1 || literals.length > ARTIFACT_SEARCH_MAX_LITERALS)
    throw invalid(`search takes 1 to ${ARTIFACT_SEARCH_MAX_LITERALS} literals.`);
  if (new Set(literals).size !== literals.length) throw invalid('search literals must be distinct.');
  return literals;
}

function assertSearchOptions(params: ArtifactSearchParams, literals: readonly string[] | undefined): void {
  const { contextLines, refs } = params;
  if (contextLines !== undefined) {
    if (!literals) throw invalid('contextLines needs search.');
    if (!Number.isInteger(contextLines) || contextLines < 0 || contextLines > ARTIFACT_SEARCH_MAX_CONTEXT_LINES)
      throw invalid(`contextLines is an integer from 0 to ${ARTIFACT_SEARCH_MAX_CONTEXT_LINES}.`);
  }
  if (refs !== undefined) {
    if (refs.length < 1 || refs.length > ARTIFACT_SEARCH_MAX_FILES - 1)
      throw invalid(`refs takes 1 to ${ARTIFACT_SEARCH_MAX_FILES - 1} extra artifacts.`);
    if (new Set([params.uri, ...refs]).size !== refs.length + 1) throw invalid('uri and refs must be distinct.');
    const clash = supplied(
      ['textPointer', params.textPointer],
      ['offset', params.offset],
      ['column', params.column],
      ['region', params.region],
      ['includeRecordedRequest', params.includeRecordedRequest],
      ['includeRecordedOperationIndex', params.includeRecordedOperationIndex],
    );
    if (clash) throw invalid(`refs searches whole artifacts and cannot combine with ${clash}.`);
  }
  if (literals && literals.length > 1) {
    const clash = supplied(['offset', params.offset], ['column', params.column]);
    if (clash)
      throw invalid(`several literals return no cursor and cannot combine with ${clash}; search one literal to page.`);
  }
}

/**
 * Search several literals over one or several artifacts. Every file is read through the same delegated grant check as
 * a single read; content reads are recorded only once the whole report exists.
 */
export async function multiArtifactSearch(
  sessionId: string,
  params: ArtifactSearchParams,
  literals: readonly string[],
): Promise<MultiSearchOutput> {
  const uris = [params.uri, ...(params.refs ?? [])];
  const results: Array<{ read: SessionArtifactPage; groups: ArtifactSearchGroup[] }> = [];
  for (const [index, uri] of uris.entries()) {
    try {
      const scope = resolveDelegatedArtifactRead(sessionId, uri, index === 0 ? params.expectedHash : undefined);
      const artifact = await sessionArtifactResolver.load(scope.sessionId, uri, { expectedHash: scope.expectedHash });
      const read = artifactPage(artifact, {
        maxBytes: ARTIFACT_TOOL_PAGE_BYTES,
        limit: params.limit,
        decodeJson: true,
        search: literals,
        ...(params.contextLines === undefined ? {} : { contextLines: params.contextLines }),
        ...(params.textPointer === undefined ? {} : { textPointer: params.textPointer }),
      });
      results.push({ read, groups: read.searchGroups ?? [] });
    } catch (error) {
      if (uris.length === 1 || !(error instanceof AppError)) throw error;
      throw new AppError(error.code, `${uri}: ${error.message.slice(error.code.length + 2)}`, {
        params: error.params,
        cause: error,
      });
    }
  }
  const files: ArtifactSearchFileResult[] = results.map(({ read, groups }) => ({
    uri: read.uri,
    hash: read.hash,
    notes: [
      ...(read.textView ? [`textView=${read.textView.pointer} utf8-sha256=${read.textView.sha256}`] : []),
      ...(read.textView?.resolvedPointer ? [`Resolved pointer: ${read.textView.resolvedPointer}`] : []),
      ...describeMultilineFields(read.multilineFields ?? []),
    ],
    groups,
  }));
  const report = formatArtifactSearchReport(files, ARTIFACT_TOOL_PAGE_BYTES - 400);
  for (const { read, groups } of results)
    if (groups.some((group) => group.matches.length > 0)) recordDelegatedContentRead(sessionId, read.uri, read.hash);
  const first = results[0].read;
  return {
    header: `literal-search ${literals.length} literals in ${files.length} files; case-sensitive; excerpts are not complete source coverage`,
    body: report.text,
    truncated: report.truncated,
    primary: { uri: first.uri, mimeType: first.mimeType, hash: first.hash, bytes: first.bytes },
    files: files.map((file) => ({
      uri: file.uri,
      hash: file.hash,
      groups: file.groups.map((group) => ({
        query: group.query,
        totalMatches: group.totalMatches,
        returnedMatches: group.matches.length,
      })),
    })),
  };
}

/** Validate the search-related parameters once; a lone literal over one file stays the cursor-paged single search. */
export function planSearch(params: ArtifactSearchParams): { single?: string; grouped?: readonly string[] } {
  const literals = searchLiterals(params.search, params.refs);
  assertSearchOptions(params, literals);
  if (!literals) return {};
  return literals.length > 1 || params.refs ? { grouped: literals } : { single: literals[0] };
}
