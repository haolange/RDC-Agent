import { z } from 'zod';
import { generateEventId } from '@shared/utils/id';
import { parseJsonValue } from '@shared/utils/jsonValue';
import { charsToTokens } from '@shared/utils/tokens';
import { hashScopedResource } from '../../runtime/ScopedResourceResolver';
import { assistantMessageText, executeAuxiliaryRequest, type AuxiliaryRequestPurpose } from './AuxiliaryRequest';
import type { PromptPlan } from '@shared/types/rdcRuntime';
import type { RequestPlan } from '@shared/types/providerCapability';
import type { ProviderReasoningContract } from '@shared/types/rdcRuntime';

/** Why a verdict request ended without a verdict; each review maps these to its own registered error codes. */
export type VerdictFailureKind = 'invalid' | 'incomplete' | 'timeout' | 'cancelled' | 'context-limit';

/** One stable system segment of a verdict request: rules or authority that stay the same across its calls. */
export interface VerdictSegment {
  id: string;
  sourcePath: string;
  content: string;
}

export interface StrictVerdictRequest<T> {
  purpose: Extract<AuxiliaryRequestPurpose, 'permission-review' | 'closing-review'>;
  sessionId: string;
  plan: RequestPlan;
  credentialHandle: string;
  reasoning: ProviderReasoningContract;
  /** Stable system segments, cached ahead of the volatile user content under the purpose's own affinity. */
  stable: readonly VerdictSegment[];
  userContent: string;
  /** Why the previous reply was refused; it follows the user content, so a retry never repeats a failed request. */
  correction?: string;
  schema: z.ZodType<T>;
  maxTokens: number;
  timeoutMs: number;
  /** Largest input the request may send, before the route's own budget and output reserve tighten it. */
  inputCapTokens: number;
  fail: (kind: VerdictFailureKind, detail: string) => Error;
  signal?: AbortSignal;
}

/** The input tokens a verdict request may send on a route: the cap, the route's budget and its window less output. */
export function verdictInputBudget(plan: RequestPlan, capTokens: number, maxTokens: number): number {
  return Math.min(capTokens, plan.contextBudgetTokens, plan.contextWindowTokens - maxTokens);
}

/** The most a correction adds to a request; a caller that fills the input budget leaves this much of it free. */
export const VERDICT_CORRECTION_MAX_CHARS = 1200;

function correctionNote(reason: string): string {
  const head = '\n\n# Previous reply refused\n';
  const tail = '\nReply again with ONLY one corrected JSON object.';
  return `${head}${reason.slice(0, VERDICT_CORRECTION_MAX_CHARS - head.length - tail.length)}${tail}`;
}

function unwrapSingleJsonFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  return match ? match[1] : trimmed;
}

/** One strict JSON verdict, or the request's own failure. */
export function parseStrictVerdict<T>(text: string, schema: z.ZodType<T>, fail: StrictVerdictRequest<T>['fail']): T {
  let value: unknown;
  try {
    value = parseJsonValue(unwrapSingleJsonFence(text));
  } catch {
    throw fail('invalid', 'expected one strict JSON verdict.');
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw fail('invalid', z.prettifyError(parsed.error));
  return parsed.data;
}

function stableSegment(segment: VerdictSegment): PromptPlan['segments'][number] {
  return {
    id: segment.id,
    kind: 'runtime-fact',
    scope: 'runtime',
    sourcePath: segment.sourcePath,
    sourceHash: hashScopedResource(segment.content),
    content: segment.content,
    stability: 'stable',
    precedence: 0,
    tokenEstimate: charsToTokens(segment.content.length),
  };
}

function verdictPromptPlan(stable: readonly VerdictSegment[], userContent: string): PromptPlan {
  const segments = stable.map(stableSegment);
  const systemPrompt = stable.map((segment) => segment.content).join('\n\n');
  return {
    id: generateEventId('prompt-plan'),
    segments,
    systemPrompt,
    totalTokenEstimate: charsToTokens(systemPrompt.length + userContent.length),
    diagnostics: [],
    stablePrefix: {
      fingerprint: hashScopedResource(systemPrompt),
      segmentIds: segments.map((segment) => segment.id),
      sourceHashes: segments.map((segment) => segment.sourceHash),
      tokenEstimate: charsToTokens(systemPrompt.length),
      volatileSegmentIds: [],
    },
  };
}

/**
 * One bounded no-tool request that must end in a strict JSON verdict. The stable segments are cached under the
 * purpose's own affinity, apart from the conversation's prefix; the request is refused before dispatch when its input
 * exceeds the budget, and a reply that is not a terminal answer without tool calls is a failure, never a verdict.
 */
export async function requestStrictVerdict<T>(request: StrictVerdictRequest<T>): Promise<T> {
  request.signal?.throwIfAborted();
  const userContent = request.correction
    ? `${request.userContent}${correctionNote(request.correction)}`
    : request.userContent;
  const promptPlan = verdictPromptPlan(request.stable, userContent);
  const requiredTokens = promptPlan.totalTokenEstimate;
  const inputBudget = verdictInputBudget(request.plan, request.inputCapTokens, request.maxTokens);
  if (!Number.isFinite(inputBudget) || inputBudget <= 0 || requiredTokens > inputBudget) {
    throw request.fail('context-limit', `the request requires ${requiredTokens} input tokens; limit ${inputBudget}.`);
  }
  const timeout = AbortSignal.timeout(request.timeoutMs);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  const attempt = async () => {
    const message = await executeAuxiliaryRequest({
      purpose: request.purpose,
      sessionId: request.sessionId,
      plan: request.plan,
      modelId: request.plan.effectiveModelId,
      credentialHandle: request.credentialHandle,
      promptPlan,
      userContent,
      tools: [],
      maxTokens: request.maxTokens,
      reasoning: request.reasoning,
      writesPromptCache: true,
      cacheAffinityScopeId: `${request.sessionId}#${request.purpose}`,
      signal,
    });
    signal.throwIfAborted();
    if (message.stopReason !== 'stop' || message.content.some((block) => block.type === 'toolCall'))
      throw request.fail('incomplete', 'no terminal verdict without tool calls.');
    return parseStrictVerdict(assistantMessageText(message), request.schema, request.fail);
  };
  let abortListener: (() => void) | undefined;
  try {
    return await Promise.race([
      attempt(),
      new Promise<never>((_resolve, reject) => {
        abortListener = () =>
          reject(
            request.signal?.aborted
              ? request.fail('cancelled', 'turn cancelled.')
              : request.fail('timeout', `no verdict within ${Math.round(request.timeoutMs / 1000)} seconds.`),
          );
        signal.addEventListener('abort', abortListener, { once: true });
        if (signal.aborted) abortListener();
      }),
    ]);
  } finally {
    if (abortListener) signal.removeEventListener('abort', abortListener);
  }
}
