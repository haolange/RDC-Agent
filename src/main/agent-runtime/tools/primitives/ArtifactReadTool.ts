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
import { sessionArtifactResolver } from '../../../sessions/artifacts/SessionArtifactResolver';
import {
  ARTIFACT_TEXT_SEARCH_MAX_MATCHES,
  type ArtifactTextSearch,
} from '../../../sessions/artifacts/SessionArtifactTextSearch';
import { materializeRecordedRdcRequest, type RecordedRequestQualification } from '../../../rdc/RecordedRdcRequest';
import { cropImageRegion, IMAGE_REGION_PARAMETER, imageRegionReceipt, type ImageRegion } from './imageRegion';
import { readArchivedJournalMessage } from './archivedJournalMessage';
import type { AgentTool } from '../../agent/AgentTool';
import type { ImageContent } from '../../core/types';
import type {
  ArtifactJsonInspection,
  ArtifactJsonTextView,
} from '../../../sessions/artifacts/SessionArtifactJsonInspection';

interface ArtifactReadParams {
  uri: string;
  offset?: number;
  column?: number;
  limit?: number;
  expectedHash?: string;
  jsonTextPointers?: string[];
  textPointer?: string;
  search?: string;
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
  jsonInspection?: ArtifactJsonInspection;
  textView?: ArtifactJsonTextView;
  search?: ArtifactTextSearch;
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
function journalMessageRead(
  sessionId: string,
  params: ArtifactReadParams & { journalMessage: number },
): { content: Array<{ type: 'text'; text: string }>; details: ArtifactReadDetails } {
  const { journalMessage, uri, expectedHash, ...selectors } = params;
  if (Object.keys(selectors).length > 0)
    throw new SessionArtifactError(
      'ARTIFACT_REQUEST_UNAVAILABLE',
      'journalMessage takes only uri and expectedHash; omit paging, selectors, search, region and recorded-request options.',
    );
  const scope = resolveDelegatedArtifactRead(sessionId, uri, expectedHash);
  const read = readArchivedJournalMessage(sessionId, uri, scope.expectedHash, journalMessage);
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

export const artifactReadTool: AgentTool<ArtifactReadParams, ArtifactReadDetails> = {
  name: 'artifact_read',
  label: '读取会话产物',
  description:
    'Read a session-owned artifact by session:// URI. Only the owning session can be read. ' +
    `Returns at most ${ARTIFACT_TOOL_PAGE_BYTES} bytes / ${ARTIFACT_READ_MAX_OUTPUT_LINES} lines. Follow the returned next offset and column with the same expectedHash; concatenate page bodies without adding separators. ` +
    'For image or plain-text reads, omit JSON selectors entirely. An image read may give region, a rectangle in source pixels, to receive that crop as PNG with the source size. Ordinary search on a tool result with one text block searches that decoded text and returns its separate hash and provenance; multiple text blocks require an explicit textPointer. jsonTextPointers parses JSON-encoded strings at successive RFC 6901 pointers after decoding json-chunks; [] validates the document itself. With textPointer, select a final plain string instead of JSON statistics: page/search its exact decoded text, with separate UTF-8 hash and decoding provenance. search is a case-sensitive single-line literal over the complete selected text, not a regex; returns bounded excerpts, total non-overlapping match count and a next cursor. Keep all selectors/search unchanged when continuing. JSON inspection, text selection and search require a pinned version. For a delegated read the grant pins the version and any supplied expectedHash must match. No code is executed; matches and statistics do not prove domain or control-flow claims.',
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
          'Optional SHA-256: 64 hex digits or sha256:<64 hex> from an Investigation record. Fail-closed with ARTIFACT_HASH_MISMATCH on mismatch. A delegated read uses its frozen grant hash and accepts a matching expectedHash.',
      },
      jsonTextPointers: {
        type: 'array',
        maxItems: 4,
        items: { type: 'string', maxLength: 256 },
        description:
          'JSON artifacts only. Omit this property entirely when reading images or plain text; [] enables JSON inspection and is not a neutral default. Requires expectedHash or a version-pinned grant. After decoding any json-chunks envelope, parse JSON text selected by each successive RFC 6901 pointer, e.g. ["/content/0/text", "/payloadJson"]. Empty array validates the JSON document. Statistics concern the final decoded value, not just the displayed page; layer hashes concern original file bytes or decoded UTF-8 text as labeled.',
      },
      textPointer: {
        type: 'string',
        maxLength: 256,
        description:
          'JSON only: RFC 6901 pointer selecting a plain string after jsonTextPointers decoding (default chain []). Returns that string as a separately hash-bound text view, with exact CRLF/Unicode. offset/column apply to this view. Does not interpret the string as JSON, code, a path or another artifact.',
      },
      search: {
        type: 'string',
        minLength: 1,
        maxLength: 256,
        description: `Optional case-sensitive single-line literal search over the full selected text. A tool result's unique text block is decoded automatically when JSON selectors are omitted; its textView identifies the selected text and hash. Counts all non-overlapping matches; returns at most ${ARTIFACT_TEXT_SEARCH_MAX_MATCHES} bounded excerpts within the page byte budget. limit bounds returned matches; next is the first omitted match. No match is an actual empty search, not a domain conclusion. Requires expectedHash or a version-pinned grant.`,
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
        return journalMessageRead(context.sessionId, { ...params, journalMessage: params.journalMessage });
      if (params.includeRecordedRequest === true && params.includeRecordedOperationIndex === true)
        throw new SessionArtifactError(
          'ARTIFACT_REQUEST_UNAVAILABLE',
          'Choose either one recorded request or the operation index, not both.',
        );
      const scope = resolveDelegatedArtifactRead(context.sessionId, params.uri, params.expectedHash);
      const result = sessionArtifactResolver.read(scope.sessionId, params.uri, {
        offset: params.offset,
        column: params.column,
        maxBytes: ARTIFACT_TOOL_PAGE_BYTES,
        limit: params.limit,
        expectedHash: scope.expectedHash,
        ...(params.jsonTextPointers === undefined ? {} : { jsonTextPointers: params.jsonTextPointers }),
        ...(params.textPointer === undefined ? {} : { textPointer: params.textPointer }),
        ...(params.search === undefined ? {} : { search: params.search }),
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
      const body = result.text ?? '';
      const recordedRequest =
        params.includeRecordedOperationIndex === true
          ? materializeRecordedRdcRequest(context, params.uri, scope.expectedHash, undefined, true)
          : params.includeRecordedRequest === true
            ? materializeRecordedRdcRequest(context, params.uri, scope.expectedHash)
            : undefined;
      if (result.imageData || (body && (!result.search || result.search.returnedMatches > 0)))
        recordDelegatedContentRead(context.sessionId, result.uri, result.hash);
      return {
        content: [
          { type: 'text', text: body ? `${header}\n\n${body}` : header },
          ...(recordedRequest
            ? [
                {
                  type: 'text' as const,
                  text: `Recorded model request (not native execution proof): ${JSON.stringify(recordedRequest)}`,
                },
              ]
            : []),
          ...(result.jsonInspection
            ? [
                {
                  type: 'text' as const,
                  text: `Whole-artifact JSON inspection (not domain validation): ${JSON.stringify(result.jsonInspection)}`,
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
          ...(result.jsonInspection ? { jsonInspection: result.jsonInspection } : {}),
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
