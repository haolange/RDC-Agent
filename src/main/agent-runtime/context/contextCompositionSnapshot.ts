import { z, type ZodType } from 'zod';
import { AppError } from '@shared/errors/appError';
import { composeContext, type ComposedContext, type CompositionTool } from './contextComposition';
import type { CompositionBlock, CompositionMessage } from './contextCompositionConversation';
import type { RequestEnvelopeSnapshot } from '@shared/types/rdcRuntime';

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

const MessagesSchema: ZodType<CompositionMessage[]> = z.array(
  z.discriminatedUnion('role', [
    z.object({
      role: z.literal('user'),
      content: z.union([z.string(), z.array(BlockSchema)]),
      derivedContext: z.unknown().optional(),
      hostOrigin: z.enum(['request-tail', 'tool-images']).optional(),
    }),
    z.object({ role: z.literal('assistant'), content: z.array(BlockSchema) }),
    z.object({
      role: z.literal('toolResult'),
      toolCallId: z.string(),
      toolName: z.string(),
      content: z.array(BlockSchema),
      details: OffloadSchema,
    }),
  ]),
) as ZodType<CompositionMessage[]>;

const ToolsSchema: ZodType<CompositionTool[]> = z.array(
  z.object({ name: z.string(), description: z.string(), parameters: z.unknown() }),
) as ZodType<CompositionTool[]>;

/**
 * The composition of a stored request. A snapshot whose messages or tools this reader cannot interpret is reported
 * as damaged, naming the request, rather than composed from part of it.
 */
export function composeSnapshot(
  snapshot: RequestEnvelopeSnapshot,
  countText: (text: string) => number,
): ComposedContext {
  const messages = MessagesSchema.safeParse(snapshot.messages);
  const tools = ToolsSchema.safeParse(snapshot.tools);
  if (!messages.success || !tools.success) {
    throw new AppError(
      'STORAGE_CORRUPT',
      `request ${snapshot.id} carries messages or tools the context report cannot read.`,
    );
  }
  const reported = snapshot.usage && !snapshot.usage.estimated ? snapshot.usage.inputTokens : undefined;
  return composeContext({
    segments: snapshot.promptPlan.segments,
    tools: tools.data,
    messages: messages.data,
    facts: snapshot.composition,
    countText,
    ...(reported !== undefined ? { reportedInputTokens: reported } : {}),
  });
}
