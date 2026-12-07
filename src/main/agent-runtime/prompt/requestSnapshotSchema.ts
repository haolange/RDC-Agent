import { z, type ZodType } from 'zod';
import {
  ProviderCacheContractSchema,
  ProviderReasoningContractSchema,
} from '@shared/provider-catalog/modelManifestSchema';
import type { RequestPlan } from '@shared/types/providerCapability';
import type { PromptSegment, RequestEnvelopeSnapshot } from '@shared/types/rdcRuntime';

/**
 * The stored form of a request snapshot. A request is a manifest, `NNN-<id>.json` in its turn's directory, that names
 * its large parts by the sha256 of their JSON; the parts are files of their scope's `.blobs` directory, written once
 * however many requests of the scope carry them. A turn resends its history with every request, so a request costs
 * its manifest and the parts no earlier request stored.
 */

export type MailboxDeliveries = NonNullable<RequestEnvelopeSnapshot['mailboxDeliveries']>;

export const PromptSegmentsSchema: ZodType<PromptSegment[]> = z.array(
  z.object({
    id: z.string(),
    kind: z.enum([
      'core-contract',
      'agent-profile',
      'scoped-instruction',
      'preloaded-skill',
      'skill-catalog',
      'tool-capability',
      'runtime-fact',
      'plan-revision',
      'delegation-capsule',
    ]),
    scope: z.enum(['builtin', 'user', 'project', 'runtime']),
    sourcePath: z.string(),
    sourceHash: z.string(),
    precedence: z.number(),
    content: z.string(),
    stability: z.enum(['stable', 'volatile']),
    tokenEstimate: z.number(),
  }),
);

/** The frozen RequestPlan was validated when the request was planned; a stored one is checked to be an object. */
export const RequestPlanPartSchema: ZodType<RequestPlan> = z.custom<RequestPlan>(
  (value) => typeof value === 'object' && value !== null && !Array.isArray(value),
);

export const MailboxDeliveriesSchema: ZodType<MailboxDeliveries> = z.array(
  z.object({
    executionId: z.string(),
    generation: z.number(),
    direction: z.enum(['to_parent', 'to_child']),
    throughSequence: z.number(),
    messageIds: z.array(z.string()),
  }),
);

const UsageSchema = z.object({
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  reasoningTokens: z.number().optional(),
  cacheReadTokens: z.number().optional(),
  cacheWriteTokens: z.number().optional(),
  cacheHitTokens: z.number().optional(),
  cacheMissTokens: z.number().optional(),
  estimated: z.boolean().optional(),
});

const ReasoningEventsSchema = z.object({
  events: z.record(z.string(), z.number()),
  summaryParts: z.array(
    z.object({
      itemKey: z.string(),
      index: z.number(),
      streamedChars: z.number(),
      completedChars: z.number().optional(),
      recovered: z.boolean(),
    }),
  ),
});

/** What a request's completion adds, stored beside its manifest so the manifest is written once. */
export const CompletionSchema = z
  .object({
    completedAt: z.string(),
    usage: UsageSchema.optional(),
    reasoningEvents: ReasoningEventsSchema.optional(),
  })
  .strict();

/** A part's name: the sha256 of its JSON. */
const PartRefSchema = z.string().regex(/^[0-9a-f]{64}$/u);

export const RequestManifestSchema = z
  .object({
    id: z.string(),
    createdAt: z.string(),
    sessionId: z.string().optional(),
    turnId: z.string().optional(),
    callIndex: z.number(),
    route: z.object({ providerId: z.string(), modelId: z.string(), protocol: z.string() }).strict(),
    requestPlan: PartRefSchema,
    promptPlan: z
      .object({
        id: z.string(),
        segments: PartRefSchema,
        systemPrompt: PartRefSchema,
        totalTokenEstimate: z.number(),
        stablePrefix: z.object({
          fingerprint: z.string(),
          segmentIds: z.array(z.string()),
          sourceHashes: z.array(z.string()),
          tokenEstimate: z.number(),
          volatileSegmentIds: z.array(z.string()),
        }),
        diagnostics: z.array(
          z.object({
            code: z.string(),
            severity: z.enum(['warning', 'error']),
            message: z.string(),
            sourcePath: z.string().optional(),
          }),
        ),
      })
      .strict(),
    /** One part per message, in order. */
    messages: z.array(PartRefSchema),
    mailboxDeliveries: MailboxDeliveriesSchema.optional(),
    tools: PartRefSchema,
    controls: PartRefSchema,
    reasoning: ProviderReasoningContractSchema,
    cache: z.object({
      enabled: z.boolean(),
      mode: ProviderCacheContractSchema.shape.mode,
      keyCarrier: ProviderCacheContractSchema.shape.keyCarrier,
      breakpointCarrier: ProviderCacheContractSchema.shape.breakpointCarrier,
      ttl: ProviderCacheContractSchema.shape.ttl,
      prefixFingerprint: z.string().optional(),
      requestKey: z.string().optional(),
      breakpoint: z.enum(['none', 'implicit', 'automatic', 'explicit', 'automatic-and-explicit']),
      stableSegmentIds: z.array(z.string()),
      stableTokenEstimate: z.number(),
      providerReported: z.boolean(),
      reason: z.string(),
    }),
    /** Every redaction of the request, its path from the request's root (`messages[3].content[0].text`). */
    redactions: z.array(z.object({ path: z.string(), reason: z.string(), hash: z.string().optional() })),
    composition: z
      .object({
        deferredTools: z.array(
          z.object({ name: z.string(), source: z.enum(['builtin', 'mcp']), chars: z.number() }).strict(),
        ),
        delegates: z.array(z.string()),
      })
      .strict(),
  })
  .strict();

export type RequestManifest = z.infer<typeof RequestManifestSchema>;

/** A stored request as its readers see it: the manifest with its completion, if the request completed. */
export type StoredRequestManifest = RequestManifest & Partial<z.infer<typeof CompletionSchema>>;
