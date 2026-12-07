import { z, type ZodType } from 'zod';
import type { ConversationWorkBlock } from './conversation';

export interface DelegationTraceStep {
  id: string;
  block: ConversationWorkBlock;
  revision: number;
}

export type DelegationContentKind = 'task' | 'final' | 'invocation' | 'parent_receipt' | 'tool_receipt' | 'sent_prompt';

export interface DelegationTraceHeader {
  sentPromptAvailable?: boolean;
  parentToolCallId: string;
  /** First paragraph only; the structured task and exact sent prompt are separate owned bodies. */
  task: string;
  taskLength: number;
  /** False until the child receives its task; a task too large to keep says so in `taskUnavailableReason`. */
  taskAvailable: boolean;
  taskUnavailableReason?: string;
  invocationAvailable: boolean;
  profile: string;
  /** Main-owned prepared request facts; absent until preparation succeeded. */
  preparedRoute?: { providerId: string; modelId: string; reasoningLevel: string };
  mode: 'wait' | 'background';
  executionId?: string;
  generation?: number;
  taskId?: string;
  childSessionId: string;
  status: 'running' | 'complete' | 'failed' | 'cancelled' | 'interrupted';
  /** Durable Task Execution lifecycle for background delegations; distinct from the child turn result. */
  executionStatus?:
    | 'queued'
    | 'running'
    | 'waiting'
    | 'cancelling'
    | 'completed'
    | 'partial'
    | 'blocked'
    | 'failed'
    | 'cancelled'
    | 'interrupted';
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  finalPreview?: string;
  finalLength?: number;
  finalAvailable?: boolean;
  finalUnavailableReason?: string;
  error?: string;
  /** Structured main-process request-preparation failure, never inferred from model output. */
  configurationError?:
    | import('./providerCapability').RequestPlanningErrorCode
    | 'AGENT_PROFILE_UNAVAILABLE'
    | 'MODEL_ROUTE_REQUIRED'
    | 'DELEGATION_REASONING_UNSUPPORTED';
  parentReceiptPreview?: string;
  parentReceiptAvailable?: boolean;
  latestAction?: string;
  latestActionStatus?: import('./conversation').ConversationToolCall['status'];
  total: number;
  revision: number;
}

/**
 * The stored head of a delegation record, also pushed with every change. A record in any other format fails this
 * strict schema and is left as it is.
 */
export const DelegationTraceHeaderSchema: ZodType<DelegationTraceHeader> = z
  .object({
    sentPromptAvailable: z.boolean().optional(),
    parentToolCallId: z.string(),
    task: z.string(),
    taskLength: z.number(),
    taskAvailable: z.boolean(),
    taskUnavailableReason: z.string().optional(),
    invocationAvailable: z.boolean(),
    profile: z.string(),
    preparedRoute: z.object({ providerId: z.string(), modelId: z.string(), reasoningLevel: z.string() }).optional(),
    mode: z.enum(['wait', 'background']),
    executionId: z.string().optional(),
    generation: z.number().optional(),
    taskId: z.string().optional(),
    childSessionId: z.string(),
    status: z.enum(['running', 'complete', 'failed', 'cancelled', 'interrupted']),
    executionStatus: z
      .enum([
        'queued',
        'running',
        'waiting',
        'cancelling',
        'completed',
        'partial',
        'blocked',
        'failed',
        'cancelled',
        'interrupted',
      ])
      .optional(),
    startedAt: z.number(),
    updatedAt: z.number(),
    completedAt: z.number().optional(),
    finalPreview: z.string().optional(),
    finalLength: z.number().optional(),
    finalAvailable: z.boolean().optional(),
    finalUnavailableReason: z.string().optional(),
    error: z.string().optional(),
    configurationError: z
      .enum([
        'MODEL_UNAVAILABLE',
        'NO_USABLE_CONTEXT_TIER',
        'PLAN_CONFLICT',
        'CONSTRAINT_REJECTED',
        'AGENT_PROFILE_UNAVAILABLE',
        'MODEL_ROUTE_REQUIRED',
        'DELEGATION_REASONING_UNSUPPORTED',
      ])
      .optional(),
    parentReceiptPreview: z.string().optional(),
    parentReceiptAvailable: z.boolean().optional(),
    latestAction: z.string().optional(),
    latestActionStatus: z.enum(['pending', 'running', 'complete', 'error', 'skipped', 'cancelled']).optional(),
    total: z.number(),
    revision: z.number(),
  })
  .strict();

export interface DelegationTracePage {
  header: DelegationTraceHeader | null;
  steps: DelegationTraceStep[];
  nextCursor: number | null;
  total: number;
  revision: number;
  error?: string;
  /** For a record that cannot be read: the file and line, for 复制详情 only. */
  errorDetail?: string;
}

/** Pushed after a delegation record changed: its new revision and head, so a collapsed card needs no read. */
export interface DelegationTraceChange {
  sessionId: string;
  parentToolCallId: string;
  revision: number;
  header: DelegationTraceHeader;
}

export interface DelegationContentPage {
  text: string;
  /** UTF-8 byte offset for the next chunk; null when complete. */
  nextOffset: number | null;
  /** Total UTF-8 bytes in the session-owned body. */
  total: number;
}

export interface DelegationContentRequest {
  sessionId: string;
  parentToolCallId: string;
  childSessionId: string;
  executionId?: string;
  generation?: number;
  kind: DelegationContentKind;
  stepId?: string;
  offset: number;
}
