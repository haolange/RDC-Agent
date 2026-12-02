import { createHash } from 'node:crypto';
import { AppError } from '@shared/errors/appError';
import type { AssistantMessage, ToolCallContent, ToolDefinition, ToolResultMessage } from '../core/types';

export type AgentLoopTerminationCode = 'AGENT_NO_PROGRESS' | 'AGENT_MAX_TURNS_EXCEEDED';

export class AgentLoopTerminationError extends AppError {
  declare readonly code: AgentLoopTerminationCode;
  readonly turn: number;
  readonly maxTurns?: number;
  readonly noProgressReason?: 'runtime-obligation';

  constructor(
    code: AgentLoopTerminationCode,
    message: string,
    options: { turn: number; maxTurns?: number; noProgressReason?: 'runtime-obligation' },
  ) {
    super(code, message);
    this.name = 'AgentLoopTerminationError';
    this.turn = options.turn;
    this.maxTurns = options.maxTurns;
    this.noProgressReason = options.noProgressReason;
  }
}

export const RUNTIME_NO_PROGRESS_INSTRUCTION = [
  '<runtime_no_progress>',
  'The immediately preceding tool round repeated the same ordered tools, arguments, outcomes, and semantic results without changing runtime state.',
  'Do not repeat the same calls while the effective tool set is unchanged. Change the action, use the returned evidence, or provide the canonical final answer.',
  '</runtime_no_progress>',
].join('\n');

export interface LoopProgressObservation {
  fingerprint: string;
  consecutiveMatches: number;
  action: 'continue' | 'inject-guidance' | 'terminate';
}

/**
 * Detects consecutive tool rounds that make no observable progress.
 *
 * The fingerprint deliberately excludes provider call ids and volatile timing
 * metadata. Runtime revision remains part of the fingerprint so deferred tool
 * activation immediately resets the guard.
 */
export class LoopProgressGuard {
  private previousFingerprint: string | null = null;
  private consecutiveMatches = 0;

  observe(
    assistantMessage: AssistantMessage,
    toolResults: readonly ToolResultMessage[],
    runtimeRevision: number,
    toolDefinitions: readonly ToolDefinition[] = [],
  ): LoopProgressObservation {
    const fingerprint = createToolRoundFingerprint(assistantMessage, toolResults, runtimeRevision);
    const toolCalls = assistantMessage.content.filter((block): block is ToolCallContent => block.type === 'toolCall');
    const definitions = new Map(toolDefinitions.map((definition) => [definition.name, definition]));
    const allPollable =
      toolCalls.length > 0 && toolCalls.every((toolCall) => definitions.get(toolCall.name)?.pollable === true);
    if (allPollable) {
      this.previousFingerprint = null;
      this.consecutiveMatches = 0;
      return { fingerprint, consecutiveMatches: 0, action: 'continue' };
    }
    if (fingerprint === this.previousFingerprint) {
      this.consecutiveMatches += 1;
    } else {
      this.previousFingerprint = fingerprint;
      this.consecutiveMatches = 1;
    }

    return {
      fingerprint,
      consecutiveMatches: this.consecutiveMatches,
      action:
        this.consecutiveMatches >= 3 ? 'terminate' : this.consecutiveMatches === 2 ? 'inject-guidance' : 'continue',
    };
  }
}

export function createToolRoundFingerprint(
  assistantMessage: AssistantMessage,
  toolResults: readonly ToolResultMessage[],
  runtimeRevision: number,
): string {
  const toolCalls = assistantMessage.content.filter((block): block is ToolCallContent => block.type === 'toolCall');
  const round = {
    runtimeRevision,
    tools: toolCalls.map((toolCall, index) => {
      const result = toolResults[index];
      return {
        name: toolCall.name,
        arguments: normalizeSemanticValue(toolCall.arguments),
        outcome: result?.isError ? 'error' : 'success',
        result: result ? normalizeToolResult(result) : null,
      };
    }),
  };
  return stableDigest(round);
}

/** The SHA-256 of a value's stable serialization: key order and volatile formatting never change it. */
export function stableDigest(value: unknown): string {
  return createHash('sha256').update(stableSerialize(value)).digest('hex');
}

/** One tool result's semantic digest: its text and details without timestamps, call ids or whitespace changes. */
export function semanticToolResultDigest(result: ToolResultMessage): string {
  return stableDigest(normalizeToolResult(result));
}

function normalizeToolResult(result: ToolResultMessage): unknown {
  return {
    content: result.content.map((block) =>
      block.type === 'text'
        ? { type: 'text', text: normalizeText(block.text) }
        : {
            type: 'image',
            mimeType: block.mimeType,
            digest: createHash('sha256').update(block.data).digest('hex'),
          },
    ),
    details: normalizeSemanticValue(result.details),
  };
}

function normalizeSemanticValue(value: unknown, key?: string): unknown {
  if (key && isVolatileKey(key)) return undefined;
  if (typeof value === 'string') return normalizeText(value);
  if (Array.isArray(value)) {
    return value.map((item) => normalizeSemanticValue(item));
  }
  if (value && typeof value === 'object') {
    const normalized: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
      const normalizedChild = normalizeSemanticValue(child, childKey);
      if (normalizedChild !== undefined) normalized[childKey] = normalizedChild;
    }
    return normalized;
  }
  return value;
}

function isVolatileKey(key: string): boolean {
  const normalized = key.replace(/[-_]/g, '').toLowerCase();
  return (
    normalized === 'callid' ||
    normalized === 'toolcallid' ||
    normalized === 'timestamp' ||
    normalized.endsWith('timestamp') ||
    normalized === 'duration' ||
    normalized.endsWith('duration') ||
    normalized === 'durationms' ||
    normalized === 'elapsedms' ||
    normalized === 'startedat' ||
    normalized === 'completedat' ||
    normalized === 'createdat' ||
    normalized === 'updatedat'
  );
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableSerialize(child)}`)
      .join(',')}}`;
  }
  return (JSON.stringify(value) as string | undefined) ?? 'null';
}
