import { createHash } from 'node:crypto';
import { AppError } from '@shared/errors/appError';
import { SessionArtifactError } from '../../../sessions/artifacts/sessionArtifactContract';
import {
  ARTIFACT_TOOL_PAGE_BYTES,
  ARTIFACT_READ_MAX_OUTPUT_LINES,
} from '../../../sessions/artifacts/sessionArtifactContract';
import {
  resolveDelegatedArtifactRead,
  recordDelegatedContentRead,
} from '../../../sessions/artifacts/DelegatedArtifactAccess';
import { artifactPage } from '../../../sessions/artifacts/sessionArtifactPage';
import { sessionArtifactResolver } from '../../../sessions/artifacts/SessionArtifactResolver';
import {
  ARTIFACT_SEARCH_MAX_CONTEXT_LINES,
  ARTIFACT_SEARCH_MAX_LITERALS,
  ARTIFACT_TEXT_SEARCH_MAX_MATCHES,
  type ArtifactTextSearch,
} from '../../../sessions/artifacts/SessionArtifactTextSearch';
import { materializeRecordedRdcRequest, type RecordedRequestQualification } from '../../../rdc/RecordedRdcRequest';
import {
  describeMultilineFields,
  type ArtifactJsonTextView,
} from '../../../sessions/artifacts/SessionArtifactJsonInspection';
import { ARTIFACT_SEARCH_MAX_FILES, multiArtifactSearch, planSearch } from './artifactMultiSearch';
import { cropImageRegion, IMAGE_REGION_PARAMETER, imageRegionReceipt, type ImageRegion } from './imageRegion';
import { readArchivedJournalMessage } from './archivedJournalMessage';
import type { AgentTool } from '../../agent/AgentTool';
import type { ImageContent } from '../../core/types';

interface ArtifactReadParams {
  uri: string;
  offset?: number;
  column?: number;
  limit?: number;
  expectedHash?: string;
  textPointer?: string;
  search?: string | string[];
  refs?: string[];
  contextLines?: number;
  includeRecordedRequest?: boolean;
  includeRecordedOperationIndex?: boolean;
  region?: ImageRegion;
  journalMessage?: number;
}

interface ArtifactReadDetails {
  uri: string;
  mimeType: string;
  hash: string;
  bytes: number;
  truncated: boolean;
  offset: number;
  limit: number;
  totalLines?: number;
  next?: { offset: number; column: number };
  owner?: string;
  source?: { toolName: string; toolCallId: string };
  textView?: ArtifactJsonTextView;
  search?: ArtifactTextSearch;
  /** A multi-literal or multi-file search: the counts of each literal in each file read. */
  searchFiles?: Array<{ uri: string; hash: string; groups: ArtifactTextSearch[] }>;
  recordedRequest?: { uri: string; hash: string; qualification: RecordedRequestQualification };
  /** A region read delivers a PNG crop; the artifact hash above stays the source identity. */
  region?: { sha256: string; bytes: number; width: number; height: number; region: ImageRegion };
  journalMessage?: { index: number; total: number; truncated: boolean };
}

/**
 * The image block an image artifact read delivers. A region read crops the granted pixels so a reviewer can enlarge
 * them without a workspace copy; the artifact hash stays the source identity beside the crop's own.
 */
function artifactImage(
  result: { mimeType: string; hash: string; imageData?: string },
  region: ImageRegion | undefined,
): { image?: ImageContent; receipt?: string; region?: NonNullable<ArtifactReadDetails['region']> } {
  if (!result.mimeType.startsWith('image/')) {
    if (region) throw new AppError('IMAGE_REGION_INVALID', 'region applies only to image artifacts.');
    return {};
  }
  if (!result.imageData)
    throw new AppError('VISION_INPUT_UNSUPPORTED', 'image evidence requires a native vision route.');
  if (!region) return { image: { type: 'image', data: result.imageData, mimeType: result.mimeType } };
  const cropped = cropImageRegion(Buffer.from(result.imageData, 'base64'), region);
  const sha256 = createHash('sha256').update(cropped.bytes).digest('hex');
  return {
    image: { type: 'image', data: cropped.bytes.toString('base64'), mimeType: 'image/png' },
    receipt: `region crop sha256=${sha256} (image/png, ${cropped.bytes.length} bytes)${imageRegionReceipt(result.hash, cropped.source, cropped.region)}`,
    region: { sha256, bytes: cropped.bytes.length, ...cropped.source, region: cropped.region },
  };
}

/** One original message of a compaction checkpoint, by the canonical #N its summary and host facts cite. */
async function journalMessageRead(
  sessionId: string,
  params: ArtifactReadParams & { journalMessage: number },
): Promise<{ content: Array<{ type: 'text'; text: string }>; details: ArtifactReadDetails }> {
  const { journalMessage, uri, expectedHash, ...selectors } = params;
  if (Object.keys(selectors).length > 0)
    throw new SessionArtifactError(
      'ARTIFACT_REQUEST_UNAVAILABLE',
      'journalMessage takes only uri and expectedHash; omit paging, selectors, search, region and recorded-request options.',
    );
  const scope = resolveDelegatedArtifactRead(sessionId, uri, expectedHash);
  const read = await readArchivedJournalMessage(sessionId, uri, scope.expectedHash, journalMessage);
  const hash = (scope.expectedHash ?? '').replace(/^sha256:/u, '');
  const header = [
    uri,
    `sha256=${hash}`,
    `journalMessage #${read.index} of ${read.total}`,
    read.truncated ? 'text blocks shortened to one page; quote nothing marked truncated as complete' : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return {
    content: [{ type: 'text', text: `${header}\n\n${JSON.stringify(read.message, null, 2)}` }],
    details: {
      uri,
      mimeType: 'application/json',
      hash,
      bytes: Buffer.byteLength(JSON.stringify(read.message)),
      truncated: read.truncated,
      offset: 1,
      limit: ARTIFACT_READ_MAX_OUTPUT_LINES,
      journalMessage: { index: read.index, total: read.total, truncated: read.truncated },
    },
  };
}

/** A search over several literals or files: one grouped report, no cursor. */
async function multiSearchResult(
  sessionId: string,
  params: ArtifactReadParams,
  literals: readonly string[],
): Promise<{ content: Array<{ type: 'text'; text: string }>; details: ArtifactReadDetails }> {
  const out = await multiArtifactSearch(sessionId, params, literals);
  return {
    content: [{ type: 'text', text: `${out.header}\n\n${out.body}` }],
    details: {
      ...out.primary,
      truncated: out.truncated,
      offset: 1,
      limit: params.limit ?? ARTIFACT_READ_MAX_OUTPUT_LINES,
      searchFiles: out.files,
    },
  };
}

export const artifactReadTool: AgentTool<ArtifactReadParams, ArtifactReadDetails> = {
  name: 'artifact_read',
  label: '读取会话产物',
  description:
    'Read a session-owned artifact by session:// URI. Only the owning session can be read. ' +
    `Returns at most ${ARTIFACT_TOOL_PAGE_BYTES} bytes / ${ARTIFACT_READ_MAX_OUTPUT_LINES} lines. Follow the returned next offset and column with the same expectedHash; concatenate page bodies without adding separators. ` +
    'A JSON artifact is shown decoded: stored chunks are joined, JSON held in strings is expanded, and a tool result shows its single text block. textPointer starts the view at an RFC 6901 pointer and walks into JSON held in strings on its own, e.g. /body/events/0. An image read may give region, a rectangle in source pixels, to receive that crop as PNG with the source size. search is a case-sensitive single-line literal over the text shown, not a regex; it returns bounded excerpts, the total non-overlapping match count and a next cursor. Keep textPointer and search unchanged when continuing. A textPointer written too shallow is followed to the one deeper key of that name and the path is reported. ' +
    `search may be up to ${ARTIFACT_SEARCH_MAX_LITERALS} literals, and refs up to ${ARTIFACT_SEARCH_MAX_FILES - 1} more artifacts to search with them, in one call: results are grouped by file and literal with zero-match pairs listed and no cursor. contextLines adds that many lines around each match. ` +
    'expectedHash is optional; the returned sha256 pins what was read. For a delegated read the grant pins the version and any supplied expectedHash must match. No code is executed; matches do not prove domain or control-flow claims.',
  parameters: {
    type: 'object',
    properties: {
      includeRecordedOperationIndex: {
        type: 'boolean',
        description:
          'Owning root General only, with expectedHash and a native RDC result anchor: materialize an index of every recorded request for that same operation in this session journal. Reports missing conversation turns, deduplicated call ids, requested args, recorded return errors and available outcome refs. Not a complete native execution inventory. Read the returned separate URI/hash; reviewer requires a separate exact-reference grant. Mutually exclusive with includeRecordedRequest.',
      },
      includeRecordedRequest: {
        type: 'boolean',
        description:
          'Opt-in for owning root General only, with expectedHash: materialize the original model RDC request from the committed session journal as a separately hash-bound artifact. Requests in the active turn are not committed yet and cannot be recovered by retrying this lookup during that turn. This is requested-argument provenance, not native execution/default resolution or an experiment receipt. Child/Skeptic access remains limited to explicitly granted artifact URI/hash; no journal access.',
      },
      uri: {
        type: 'string',
        description: 'Canonical URI: session://<plans|investigation|tool-outputs|surfaces>/<relative-path>',
      },
      offset: {
        type: 'integer',
        description: 'Start line number (1-based, default: 1). Ignored for images.',
      },
      region: IMAGE_REGION_PARAMETER,
      journalMessage: {
        type: 'integer',
        minimum: 0,
        description:
          'With a compaction checkpoint source URI (session://tool-outputs/compaction-authority/<id>.json) and its expectedHash: return original journal message #N, the canonical index a derived context, its host facts and its media index cite. The whole checkpoint chain is verified by hash first; images appear as references to open with artifact_read. Takes no other selector.',
      },
      column: {
        type: 'integer',
        minimum: 0,
        description:
          'UTF-16 column within the starting line, default 0. Use the exact next.column returned for a split line.',
      },
      limit: {
        type: 'integer',
        description: `Maximum lines to return (default/max: ${ARTIFACT_READ_MAX_OUTPUT_LINES}).`,
      },
      expectedHash: {
        type: 'string',
        description:
          'Optional SHA-256: 64 hex digits or sha256:<64 hex> from an Investigation record, to fail with ARTIFACT_HASH_MISMATCH (naming the current hash) if the artifact changed. A delegated read uses its frozen grant hash and accepts a matching expectedHash.',
      },
      textPointer: {
        type: 'string',
        maxLength: 256,
        description:
          'JSON only: RFC 6901 pointer where the view starts, e.g. /body or /content/0/text/events/3. Where the pointer passes a string that holds JSON, it continues inside it. A string is shown exactly; an object or array as indented JSON. A missing key is reported with the keys that are there.',
      },
      refs: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: ARTIFACT_SEARCH_MAX_FILES - 1,
        description:
          'Extra artifact URIs searched with uri in the same call, each read under the same grant as uri. Only with search; not with textPointer, paging, region or recorded-request options.',
      },
      contextLines: {
        type: 'integer',
        minimum: 0,
        maximum: ARTIFACT_SEARCH_MAX_CONTEXT_LINES,
        description: 'With search: lines before and after each match to include.',
      },
      search: {
        anyOf: [
          { type: 'string', minLength: 1, maxLength: 256 },
          {
            type: 'array',
            items: { type: 'string', minLength: 1, maxLength: 256 },
            minItems: 1,
            maxItems: ARTIFACT_SEARCH_MAX_LITERALS,
          },
        ],
        description: `Optional case-sensitive single-line literal search over the text shown (the decoded view, or what textPointer selects). Counts all non-overlapping matches; returns at most ${ARTIFACT_TEXT_SEARCH_MAX_MATCHES} bounded excerpts within the page byte budget. limit bounds returned matches; next is the first omitted match. No match is an actual empty search, not a domain conclusion.`,
      },
    },
    required: ['uri'],
  },
  spec: {
    isReadOnly: true,
    concurrency: 'shared',
    isDestructive: false,
    sideEffect: 'none',
    category: 'file',
    requiresApproval: false,
  },
  permissionHint: 'readonly',

  async execute(_toolCallId, params, signal, _onUpdate, context) {
    if (signal?.aborted) throw new Error('Aborted');
    if (!context?.sessionId) {
      return {
        content: [{ type: 'text', text: 'ARTIFACT_SESSION_DENIED: artifact_read requires an active owning session.' }],
        isError: true,
        details: {
          uri: params.uri,
          mimeType: '',
          hash: '',
          bytes: 0,
          truncated: false,
          offset: 1,
          limit: ARTIFACT_READ_MAX_OUTPUT_LINES,
        },
      };
    }
    try {
      if (params.journalMessage !== undefined)
        return await journalMessageRead(context.sessionId, { ...params, journalMessage: params.journalMessage });
      if (params.includeRecordedRequest === true && params.includeRecordedOperationIndex === true)
        throw new SessionArtifactError(
          'ARTIFACT_REQUEST_UNAVAILABLE',
          'Choose either one recorded request or the operation index, not both.',
        );
      const plan = planSearch(params);
      if (plan.grouped) return await multiSearchResult(context.sessionId, params, plan.grouped);
      const scope = resolveDelegatedArtifactRead(context.sessionId, params.uri, params.expectedHash);
      const artifact = await sessionArtifactResolver.load(scope.sessionId, params.uri, {
        expectedHash: scope.expectedHash,
      });
      const result = artifactPage(artifact, {
        offset: params.offset,
        column: params.column,
        maxBytes: ARTIFACT_TOOL_PAGE_BYTES,
        limit: params.limit,
        decodeJson: true,
        ...(params.textPointer === undefined ? {} : { textPointer: params.textPointer }),
        ...(plan.single === undefined ? {} : { search: plan.single }),
        ...(params.contextLines === undefined ? {} : { contextLines: params.contextLines }),
        ...(context.visionInputMode === 'native' ? { includeImageData: true } : {}),
      });
      const image = artifactImage(result, params.region);
      const header = [
        result.uri,
        result.mimeType,
        `${result.bytes} bytes`,
        `sha256=${result.hash}`,
        result.owner ? `owner=${result.owner}` : null,
        result.source ? `source=${result.source.toolName}/${result.source.toolCallId}` : null,
        result.next
          ? `next=${JSON.stringify(result.next)}; continue with same URI/hash and text-view/search parameters; concatenate read pages verbatim`
          : null,
        result.textView ? `textView=${result.textView.pointer} utf8-sha256=${result.textView.sha256}` : null,
        image.receipt,
        result.search
          ? `literal-search total=${result.search.totalMatches} returned=${result.search.returnedMatches}; excerpts are not complete source coverage`
          : null,
      ]
        .filter(Boolean)
        .join(' · ');
      const resolvedPointer = result.textView?.resolvedPointer;
      const body = result.text ?? '';
      const recordedRequest =
        params.includeRecordedOperationIndex === true
          ? await materializeRecordedRdcRequest(context, params.uri, scope.expectedHash, undefined, true)
          : params.includeRecordedRequest === true
            ? await materializeRecordedRdcRequest(context, params.uri, scope.expectedHash)
            : undefined;
      if (result.imageData || (body && (!result.search || result.search.returnedMatches > 0)))
        recordDelegatedContentRead(context.sessionId, result.uri, result.hash);
      return {
        content: [
          {
            type: 'text',
            text: [
              header,
              resolvedPointer ? `Resolved pointer: ${resolvedPointer}` : null,
              ...describeMultilineFields(result.multilineFields ?? []),
              body ? `\n${body}` : null,
            ]
              .filter((part) => part !== null)
              .join('\n'),
          },
          ...(recordedRequest
            ? [
                {
                  type: 'text' as const,
                  text: `Recorded model request (not native execution proof): ${JSON.stringify(recordedRequest)}`,
                },
              ]
            : []),
          ...(result.textView
            ? [
                {
                  type: 'text' as const,
                  text: `Decoded text provenance (not execution or domain validation): ${JSON.stringify(result.textView)}`,
                },
              ]
            : []),
          ...(image.image ? [image.image] : []),
        ],
        details: {
          uri: result.uri,
          mimeType: result.mimeType,
          hash: result.hash,
          bytes: result.bytes,
          truncated: result.truncated,
          offset: result.offset,
          limit: result.limit,
          totalLines: result.totalLines,
          next: result.next,
          owner: result.owner,
          source: result.source,
          ...(recordedRequest ? { recordedRequest } : {}),
          ...(result.textView ? { textView: result.textView } : {}),
          ...(result.search ? { search: result.search } : {}),
          ...(image.region ? { region: image.region } : {}),
        },
      };
    } catch (error) {
      const code = error instanceof AppError ? error.code : 'ARTIFACT_SESSION_DENIED';
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: 'text', text: message.startsWith(code) ? message : `${code}: ${message}` }],
        isError: true,
        details: {
          uri: params.uri,
          mimeType: '',
          hash: '',
          bytes: 0,
          truncated: false,
          offset: 1,
          limit: ARTIFACT_READ_MAX_OUTPUT_LINES,
        },
      };
    }
  },
};
