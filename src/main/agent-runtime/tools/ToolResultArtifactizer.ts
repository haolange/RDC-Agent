import * as fs from 'fs';
import { z } from 'zod';
import { toolResultDisplay } from '@shared/utils/toolResultDisplay';
import {
  TOOL_RECEIPT_DECODED_TEXT_HEADING,
  TOOL_RECEIPT_EVIDENCE_GAP_PREFIX,
  TOOL_RECEIPT_IMAGE_EVIDENCE_HEADING,
} from '@shared/constants/toolReceiptHeadings';
import { SessionArtifactError } from '../../sessions/artifacts/sessionArtifactContract';
import {
  SESSION_ARTIFACT_MAX_IMAGE_BYTES,
  TOOL_RESULT_ARTIFACTIZE_THRESHOLD_BYTES,
  formatSessionArtifactUri,
} from '../../sessions/artifacts/sessionArtifactContract';
import { sha256Hex } from '../../runtime/contentHash';
import {
  sessionArtifactResolver,
  type SessionArtifactResolver,
} from '../../sessions/artifacts/SessionArtifactResolver';
import { grantDelegatedOutput } from '../../sessions/artifacts/DelegatedArtifactAccess';
import { StoredToolImageRefSchema } from '../../sessions/artifacts/ToolReceiptImages';
import { rewriteToolResult, toolFailure } from '../../runtime/toolFailure';
import { ToolResultSummarizer } from './ToolResultSummarizer';
import { STORABLE_IMAGE_EXTENSION, storeToolImage, toolArtifactNamespace } from './ToolImageArtifact';
import type { ErrorCode } from '@shared/errors/errorCodes';
import type { SessionArtifactizedEnvelope, StoredToolImageRef } from '../../sessions/artifacts/sessionArtifactContract';
import type { AgentToolResult } from '../agent/AgentTool';
import type { ImageContent } from '../core/types';

const summarizer = new ToolResultSummarizer();

const SAFE_TOOL_CALL_ID = /[^A-Za-z0-9._-]+/g;

/** The stored payload is this module's own serialization; reading it back keeps exactly its JSON values. */
const StoredPayloadSchema = z.object({
  content: z.unknown().optional(),
  details: z.unknown().optional(),
  evidenceImages: z.array(StoredToolImageRefSchema).optional(),
});

export interface ArtifactizeToolResultInput {
  sessionId: string | null | undefined;
  toolCallId: string;
  toolName: string;
  result: AgentToolResult;
  resolver?: SessionArtifactResolver;
  thresholdBytes?: number;
  /** Preserve a small result inline while also giving it a durable evidence URI. */
  pinBelowThreshold?: boolean;
}

function serializeResult(result: AgentToolResult): string {
  return JSON.stringify({
    content: result.content,
    details: result.details ?? null,
  });
}

function serializeEnvelope(
  sessionId: string,
  source: { toolName: string; toolCallId: string },
  result: AgentToolResult,
  storedContent: unknown,
  evidenceImages: readonly StoredToolImageRef[],
): { envelope: string; record: SessionArtifactizedEnvelope } {
  const payload = JSON.stringify({
    content: storedContent,
    details: result.details ?? null,
    ...(evidenceImages.length ? { evidenceImages } : {}),
  });
  const payloadBytes = Buffer.from(payload, 'utf8');
  const parsed = StoredPayloadSchema.parse(JSON.parse(payload));
  const record: SessionArtifactizedEnvelope = {
    owner: sessionId,
    ownerScope: 'product-session',
    source,
    hash: sha256Hex(payloadBytes),
    size: payloadBytes.length,
    mime: 'application/json',
    content: parsed.content,
    details: parsed.details,
    ...(parsed.evidenceImages ? { evidenceImages: parsed.evidenceImages } : {}),
  };
  const serialized = JSON.stringify(record);
  const chunks = Array.from({ length: Math.ceil(serialized.length / 4000) }, (_, index) =>
    serialized.slice(index * 4000, (index + 1) * 4000),
  );
  return {
    envelope: JSON.stringify(
      { encoding: 'json-chunks', reconstruction: 'Join chunks without separators, then parse JSON.', chunks },
      null,
      2,
    ),
    record,
  };
}

function failClosed(code: ErrorCode, message: string): AgentToolResult {
  return toolFailure(code, message.startsWith(code) ? message : `${code}: ${message}`, { artifactized: false });
}

function persistenceFailure(
  input: ArtifactizeToolResultInput,
  code: ErrorCode,
  message: string,
  serialized: string,
): AgentToolResult {
  // The effect has already returned. A delivery failure must not erase that fact
  // or invite a second mutation/cleanup. This remains an error, never evidence.
  const inline = Buffer.byteLength(serialized, 'utf8') <= TOOL_RESULT_ARTIFACTIZE_THRESHOLD_BYTES;
  const detailsInline = Buffer.byteLength(JSON.stringify(input.result.details ?? null), 'utf8') <= 8 * 1024;
  const summary = summarizer.trySummarize(input.toolName, input.result, 400);
  const diagnostic = `${code}: ${message}\nTool execution already returned ${input.result.isError === true ? 'an error' : 'successfully'}; artifact persistence failed. Do not repeat the operation solely because of this persistence error. This offload created no tool-result artifact reference. Verify any separately returned execution receipt independently.`;
  return toolFailure(
    code,
    [
      { type: 'text', text: diagnostic },
      ...(inline
        ? input.result.content
        : [
            {
              type: 'text' as const,
              text: (summary ?? 'Full execution result unavailable: artifact persistence failed.').slice(0, 1024),
            },
          ]),
    ],
    {
      artifactized: false,
      executionResult: { isError: input.result.isError === true, inline, detailsInline },
      ...(detailsInline ? { originalDetails: input.result.details ?? null } : {}),
    },
  );
}

interface StoredResultImages {
  /** The result content with every image block replaced by its stored reference. */
  content: Array<AgentToolResult['content'][number] | StoredToolImageRef>;
  evidence: StoredToolImageRef[];
  /** Every image the receipt names, in content then evidence order. */
  references: Array<{ uri: string; hash: string }>;
  created: Array<{ uri: string; hash: string }>;
  /** Evidence pixels that could not be kept, stated in the receipt instead of failing the read. */
  gaps: string[];
}

function storeImage(
  target: { resolver: SessionArtifactResolver; owner: string; namespace: string },
  block: ImageContent,
  stored: StoredResultImages,
): StoredToolImageRef {
  const extension = STORABLE_IMAGE_EXTENSION[block.mimeType];
  if (!extension) throw new SessionArtifactError('ARTIFACT_MIME_DENIED', `unsupported image MIME: ${block.mimeType}`);
  const bytes = Buffer.from(block.data, 'base64');
  const written = storeToolImage(
    target.resolver,
    { owner: target.owner, namespace: target.namespace, kind: 'image' },
    { extension, mimeType: block.mimeType, bytes },
  );
  if (written.created) stored.created.push({ uri: written.uri, hash: written.hash });
  stored.references.push({ uri: written.uri, hash: written.hash });
  return { type: 'image', ref: written.uri, hash: written.hash, mimeType: block.mimeType, bytes: bytes.length };
}

/**
 * Keep image bytes as native image artifacts. Embedding base64 in the JSON envelope applies the text-file cap to an
 * otherwise valid raster and makes read_image fail before its pixels can reach the model. Evidence pixels that the
 * artifact store cannot hold leave a stated gap; the read itself already succeeded on its own pixels.
 */
function storeResultImages(
  target: { resolver: SessionArtifactResolver; owner: string; namespace: string },
  result: AgentToolResult,
  evidenceImages: readonly ImageContent[],
  stored: StoredResultImages,
): void {
  stored.content = result.content.map((block) =>
    block.type === 'image' && block.data ? storeImage(target, block, stored) : block,
  );
  for (const block of evidenceImages) {
    const bytes = Buffer.byteLength(block.data, 'base64');
    if (!STORABLE_IMAGE_EXTENSION[block.mimeType]) {
      stored.gaps.push(`${TOOL_RECEIPT_EVIDENCE_GAP_PREFIX}${block.mimeType} is not a storable image type.`);
    } else if (bytes > SESSION_ARTIFACT_MAX_IMAGE_BYTES) {
      stored.gaps.push(`${TOOL_RECEIPT_EVIDENCE_GAP_PREFIX}${bytes} bytes exceed the image artifact limit.`);
    } else {
      stored.evidence.push(storeImage(target, block, stored));
    }
  }
}

function imageEvidenceText(stored: StoredResultImages): string {
  const listed = stored.references.length
    ? `\n${TOOL_RECEIPT_IMAGE_EVIDENCE_HEADING}\n` +
      stored.references.map((image) => `${image.uri}\nsha256:${image.hash}`).join('\n')
    : '';
  return listed + stored.gaps.map((gap) => `\n${gap}`).join('');
}

function removeIncompleteImageArtifacts(
  resolver: SessionArtifactResolver,
  sessionId: string,
  created: Array<{ uri: string; hash: string }>,
): void {
  for (const image of created) {
    try {
      const target = resolver.resolve(sessionId, image.uri).absolutePath;
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;
      if (sha256Hex(fs.readFileSync(target)) === image.hash) fs.unlinkSync(target);
    } catch {
      // A failed offload remains a failure; never remove a path we cannot verify.
    }
  }
}

/**
 * 超阈值工具结果卸货到 session://tool-outputs/。
 * 失败 fail-closed，禁止静默截断当成功。
 */
export function artifactizeToolResult(input: ArtifactizeToolResultInput): AgentToolResult {
  // Artifact reads already enforce paging, hash, scope and vision limits. Rewrapping
  // their pages creates recursive references and makes original recovery impossible.
  if (input.toolName === 'artifact_read') return input.result;
  const { evidenceImages = [], structuredData: _structuredData, ...result } = input.result;
  let serialized: string;
  try {
    serialized = serializeResult(result);
  } catch (error) {
    return failClosed('ARTIFACT_WRITE_FAILED', error instanceof Error ? error.message : String(error));
  }
  const threshold = input.thresholdBytes ?? TOOL_RESULT_ARTIFACTIZE_THRESHOLD_BYTES;
  const belowThreshold = Buffer.byteLength(serialized, 'utf8') <= threshold;
  if (belowThreshold && !input.pinBelowThreshold) {
    return result;
  }

  const sessionId = input.sessionId?.trim() || null;
  if (!sessionId) {
    return failClosed('ARTIFACT_SESSION_DENIED', 'cannot offload a tool result without an owning session.');
  }

  const toolCallId = (input.toolCallId || 'tool').replace(SAFE_TOOL_CALL_ID, '_').slice(0, 80) || 'tool';
  const namespace = toolArtifactNamespace(sessionId);
  const uri = formatSessionArtifactUri('tool-outputs', `${namespace.prefix}${toolCallId}.json`);
  const resolver = input.resolver ?? sessionArtifactResolver;
  const ownerSessionId = namespace.owner;
  const images: StoredResultImages = { content: [], evidence: [], references: [], created: [], gaps: [] };
  let manifestWritten = false;

  try {
    storeResultImages({ resolver, owner: ownerSessionId, namespace: namespace.prefix }, result, evidenceImages, images);
    const storedContent = images.content;
    const { envelope, record } = serializeEnvelope(
      ownerSessionId,
      { toolName: input.toolName, toolCallId: input.toolCallId || toolCallId },
      result,
      storedContent,
      images.evidence,
    );
    const written = resolver.write(ownerSessionId, uri, Buffer.from(envelope, 'utf8'), {
      mimeType: 'application/json',
    });
    manifestWritten = true;
    for (const image of images.references) grantDelegatedOutput(sessionId, image.uri, image.hash);
    grantDelegatedOutput(sessionId, written.uri, written.hash);
    const evidenceText = imageEvidenceText(images);
    if (belowThreshold) {
      return rewriteToolResult(
        result,
        [
          ...result.content,
          { type: 'text', text: `Evidence ref: ${written.uri}\nhash: ${written.hash}${evidenceText}` },
        ],
        {
          ...(typeof result.details === 'object' && result.details !== null ? result.details : {}),
          evidenceArtifact: {
            ref: written.uri,
            hash: written.hash,
            owner: record.owner,
            ownerScope: record.ownerScope,
            source: record.source,
          },
        },
      );
    }
    const summary =
      summarizer.trySummarize(input.toolName, result, 400) ?? `[${input.toolName}] ${record.size} bytes stored`;
    // Delegated reads use the exact hash pinned by grantDelegatedOutput above.
    const expectedHash = ownerSessionId === sessionId ? written.hash : undefined;
    const textReads = storedContent
      .flatMap((block, index) =>
        block.type === 'text' && block.text
          ? [{ uri: written.uri, expectedHash, textPointer: `/content/${index}/text` }]
          : [],
      )
      .slice(0, 8);
    const textReadHint = textReads.length
      ? `\n${TOOL_RECEIPT_DECODED_TEXT_HEADING}\n` + textReads.map((selection) => JSON.stringify(selection)).join('\n')
      : '';
    // Offload large text and evidence payloads, but keep native image blocks in
    // the model result. ContextManager bridges them into the next vision input;
    // replacing them with a URI would make read_image look successful while the
    // model never receives pixels.
    const imageBlocks = result.content.filter((block) => block.type === 'image' && Boolean(block.data));
    const display = toolResultDisplay(input.toolName, result.details);
    return rewriteToolResult(
      result,
      [
        {
          type: 'text',
          text: `${summary}\nref: ${written.uri}\nhash: ${written.hash}${textReadHint}${evidenceText}`,
        },
        ...imageBlocks,
      ],
      {
        artifactized: true,
        ...(result.details &&
        typeof result.details === 'object' &&
        'imagePreviews' in result.details &&
        Array.isArray(result.details.imagePreviews)
          ? { imagePreviews: result.details.imagePreviews }
          : {}),
        ref: written.uri,
        hash: written.hash,
        summary,
        bytes: record.size,
        mimeType: record.mime,
        owner: record.owner,
        ownerScope: record.ownerScope,
        source: record.source,
        ...(display ? { display } : {}),
      },
    );
  } catch (error) {
    if (!manifestWritten) removeIncompleteImageArtifacts(resolver, ownerSessionId, images.created);
    if (error instanceof SessionArtifactError) {
      return persistenceFailure(input, error.code, error.message, serialized);
    }
    return persistenceFailure(
      input,
      'ARTIFACT_WRITE_FAILED',
      error instanceof Error ? error.message : String(error),
      serialized,
    );
  }
}
