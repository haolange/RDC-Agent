import { z, type ZodType } from 'zod';
import { AppError } from '@shared/errors/appError';
import { tokenizerService } from '../core/TokenizerService';
import { encodePart } from '../prompt/requestSnapshotParts';
import { composeContext, type ComposedContext, type CompositionTool } from './contextComposition';
import {
  messagePiece,
  type CompositionBlock,
  type CompositionMessage,
  type MessagePiece,
} from './contextCompositionConversation';
import type { CompositionDraft } from './contextCompositionDraft';
import type { PromptSegment, RequestCompositionFacts, RequestEnvelopeSnapshot } from '@shared/types/rdcRuntime';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const BlockSchema: ZodType<CompositionBlock> = z.union([
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('thinking'), text: z.string().optional() }),
  z.object({ type: z.literal('toolCall'), id: z.string(), name: z.string(), arguments: z.unknown() }),
  z.object({
    type: z.literal('image'),
    mimeType: z.string(),
    data: z.string().optional(),
    byteLength: z.number().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
  }),
]);

/** Only what the composition reads of a tool result's details: whether its output was stored, and how big it was. */
const OffloadSchema = z
  .unknown()
  .optional()
  .transform((value) =>
    isRecord(value) && value.artifactized === true && typeof value.bytes === 'number'
      ? { artifactized: true, bytes: value.bytes }
      : undefined,
  );

const MessageSchema = z.discriminatedUnion('role', [
  z.object({
    role: z.literal('user'),
    content: z.union([z.string(), z.array(BlockSchema)]),
    derivedContext: z.unknown().optional(),
    hostOrigin: z.enum(['request-tail', 'tool-images', 'host-prompt', 'recovery']).optional(),
  }),
  z.object({ role: z.literal('assistant'), content: z.array(BlockSchema) }),
  z.object({
    role: z.literal('toolResult'),
    toolCallId: z.string(),
    toolName: z.string(),
    content: z.array(BlockSchema),
    details: OffloadSchema,
  }),
]) as ZodType<CompositionMessage>;

const ToolsSchema: ZodType<CompositionTool[]> = z.array(
  z.object({ name: z.string(), description: z.string(), parameters: z.unknown() }),
) as ZodType<CompositionTool[]>;

/** One request as the composition reads it: its messages named by their content's hash, read only when not yet composed. */
export interface CompositionRequest {
  id: string;
  modelId: string;
  segments: readonly PromptSegment[];
  tools: unknown;
  messages: readonly { hash: string; read: () => unknown }[];
  facts: RequestCompositionFacts;
  /** The provider's input token count, once the request completed with one. */
  reportedInputTokens?: number;
}

/** The pieces hold their messages' text, so they are bounded by the characters they hold, like the token cache. */
const PIECES_MAX_CHARS = 8_000_000;
const pieces = new Map<string, { piece: MessagePiece; chars: number }>();
let piecesChars = 0;

function draftChars(drafts: readonly CompositionDraft[]): number {
  return drafts.reduce((total, draft) => total + (draft.text?.length ?? 0) + draftChars(draft.children ?? []), 0);
}

function pieceDrafts(piece: MessagePiece): CompositionDraft[] {
  if (piece.kind === 'tool-images') return piece.images;
  return 'drafts' in piece ? piece.drafts : [piece.draft];
}

function damaged(request: CompositionRequest): AppError {
  return new AppError(
    'STORAGE_CORRUPT',
    `request ${request.id} carries messages or tools the context report cannot read.`,
  );
}

/**
 * A message's piece, kept by its content's hash and the model it was counted for; the message is read and validated
 * only when its piece is not kept.
 */
function pieceOf(
  request: CompositionRequest,
  message: CompositionRequest['messages'][number],
  countText: (text: string) => number,
): MessagePiece {
  const key = `${request.modelId}\n${message.hash}`;
  const kept = pieces.get(key);
  if (kept) {
    pieces.delete(key);
    pieces.set(key, kept);
    return kept.piece;
  }
  const parsed = MessageSchema.safeParse(message.read());
  if (!parsed.success) throw damaged(request);
  const piece = messagePiece(parsed.data, countText);
  const chars = draftChars(pieceDrafts(piece));
  pieces.set(key, { piece, chars });
  piecesChars += chars;
  for (const [oldest, entry] of pieces) {
    if (piecesChars <= PIECES_MAX_CHARS) break;
    pieces.delete(oldest);
    piecesChars -= entry.chars;
  }
  return piece;
}

/**
 * What one request carried, item by item, counted with the model's tokenizer. A request whose messages or tools this
 * reader cannot interpret is reported as damaged, naming the request, rather than composed from part of it.
 */
export function composeRequest(request: CompositionRequest): ComposedContext {
  const countText = (text: string) => tokenizerService.countTokens(text, request.modelId);
  const tools = ToolsSchema.safeParse(request.tools);
  if (!tools.success) throw damaged(request);
  return composeContext({
    segments: request.segments,
    tools: tools.data,
    conversation: request.messages.map((message) => pieceOf(request, message, countText)),
    facts: request.facts,
    countText,
    ...(request.reportedInputTokens !== undefined ? { reportedInputTokens: request.reportedInputTokens } : {}),
  });
}

/** A request just built: its messages are in memory, encoded when the request was stored. */
export function snapshotCompositionRequest(snapshot: RequestEnvelopeSnapshot): CompositionRequest {
  return {
    id: snapshot.id,
    modelId: snapshot.route.modelId,
    segments: snapshot.promptPlan.segments,
    tools: snapshot.tools,
    messages: snapshot.messages.map((message) => ({ hash: encodePart(message).hash, read: () => message })),
    facts: snapshot.composition,
  };
}
