import { AppError } from '@shared/errors/appError';
import { hashScopedResource } from '../../runtime/ScopedResourceResolver';
import type { AgentMessage } from '../core/types';
import type { CompressResult } from '../agent/ContextManager';

export interface ContextCheckpoint {
  uri: string;
  hash: string;
  context: string;
  usage?: { inputTokens: number; outputTokens: number };
}
export interface InstalledWindowSnapshot {
  count: number;
  hash: string;
  window: AgentMessage[];
  windowIndices?: Array<number | null>;
}

export interface RecoverableContextWindowOptions {
  tokenLimit: number | (() => number);
  estimate: (messages: AgentMessage[]) => number;
  measureOccupancy?: (messages: AgentMessage[]) => number;
  triggerLimit?: number | (() => number);
  save: (messages: AgentMessage[], signal?: AbortSignal) => Promise<ContextCheckpoint>;
  generate: (
    source: AgentMessage[],
    checkpoint: ContextCheckpoint,
    signal?: AbortSignal,
    sourceIndices?: Array<number | null>,
  ) => Promise<AgentMessage>;
  verify: (checkpoint: ContextCheckpoint) => Promise<void>;
  installed?: (message: AgentMessage, checkpoint: ContextCheckpoint, view: InstalledWindowSnapshot) => Promise<void>;
  restore?: (messages: AgentMessage[]) => Promise<InstalledWindowSnapshot | null>;
  afterInstall?: (
    checkpoint: ContextCheckpoint,
    view: InstalledWindowSnapshot,
    source: AgentMessage[],
  ) => Promise<void>;
}

function resolveHandoffIndices(
  previous: InstalledWindowSnapshot | undefined,
  previousMatches: boolean,
  source: AgentMessage[],
  end: number,
): Array<number | null> {
  if (!previousMatches || !previous || previous.count > end) {
    return source.map((_, index) => index);
  }
  const priorIndices =
    previous.windowIndices?.length === previous.window.length
      ? previous.windowIndices
      : previous.window.map((msg, idx) => (idx === 0 && msg.role === 'user' && msg.derivedContext ? null : idx));
  const appendedIndices = source.slice(previous.count).map((_, offset) => previous.count + offset);
  return [...priorIndices, ...appendedIndices];
}

function resolveCompactionTail(messages: AgentMessage[]): {
  end: number;
  lastUser: number;
  externalizeInput: boolean;
} {
  let end = Math.max(0, messages.length - 4);
  while (end > 0 && messages[end]?.role === 'toolResult') end -= 1;
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === 'user' && !message.derivedContext) {
      lastUser = i;
      break;
    }
  }
  const externalizeInput = messages.length === 1 && messages[0]?.role === 'user';
  if (end === 0 && !externalizeInput)
    throw new AppError('CONTEXT_CANNOT_FIT', 'current tool group exceeds the request budget; nothing was removed.');
  if (externalizeInput) end = 1;
  return { end, lastUser, externalizeInput };
}

function buildCandidateAndIndices(input: {
  message: AgentMessage;
  messages: AgentMessage[];
  end: number;
  lastUser: number;
  externalizeInput: boolean;
}): { candidate: AgentMessage[]; candidateIndices: Array<number | null> } {
  const retainedUser =
    !input.externalizeInput && input.lastUser >= 0 && input.lastUser < input.end ? [input.lastUser] : [];
  const candidateIndices: Array<number | null> = [
    null,
    ...retainedUser,
    ...Array.from({ length: input.messages.length - input.end }, (_, offset) => input.end + offset),
  ];
  const candidate = [
    input.message,
    ...retainedUser.map((idx) => input.messages[idx]!),
    ...input.messages.slice(input.end),
  ].map((value) => {
    // A pre-checkpoint response ID would let a stateful adapter omit the new
    // portable state. New responses after installation may resume normally.
    if (value.role !== 'assistant' || !value.providerState) return value;
    const { providerState: _state, ...portable } = value;
    return portable;
  });
  return { candidate, candidateIndices };
}

/** Derived model window only. Callers retain the complete canonical execution journal. */
export class RecoverableContextWindow {
  private installed: InstalledWindowSnapshot | undefined;
  private failedSource: string | undefined;
  private pending = false;
  private restoreChecked = false;

  constructor(private readonly options: RecoverableContextWindowOptions) {}

  private get tokenLimit(): number {
    return typeof this.options.tokenLimit === 'function' ? this.options.tokenLimit() : this.options.tokenLimit;
  }

  private get triggerLimit(): number {
    if (this.options.triggerLimit === undefined) return this.tokenLimit;
    return typeof this.options.triggerLimit === 'function' ? this.options.triggerLimit() : this.options.triggerLimit;
  }

  private measure(messages: AgentMessage[]): number {
    return this.options.measureOccupancy ? this.options.measureOccupancy(messages) : this.options.estimate(messages);
  }

  async prepare(
    messages: AgentMessage[],
    signal?: AbortSignal,
    onProgress?: (progress: import('@shared/types/agentRuntime').AgentContextCompactedPayload) => void,
  ): Promise<CompressResult> {
    signal?.throwIfAborted();
    if (!this.restoreChecked) {
      this.restoreChecked = true;
      const restored = await this.options.restore?.(messages);
      signal?.throwIfAborted();
      if (
        restored &&
        restored.count <= messages.length &&
        hashScopedResource(messages.slice(0, restored.count)) === restored.hash
      ) {
        this.installed = restored;
      }
    }
    const previous = this.installed;
    const previousMatches = previous && hashScopedResource(messages.slice(0, previous.count)) === previous.hash;
    const window = previousMatches ? [...previous.window, ...messages.slice(previous.count)] : [...messages];
    if (this.measure(window) <= this.triggerLimit) return { messages: window };
    if (this.pending) throw new AppError('CONTEXT_COMPACTION_BUSY', 'wait for the current checkpoint.');
    const sourceHash = hashScopedResource(messages);
    if (this.failedSource === sourceHash)
      throw new AppError(
        'CONTEXT_CANNOT_FIT',
        'unchanged source previously failed compaction; explicit recovery required.',
      );

    // Retain the latest user input and the complete latest tool-call/result group.
    // A single oversized first input cannot be made safe by deleting its middle or images.
    const { end, lastUser, externalizeInput } = resolveCompactionTail(messages);
    this.pending = true;
    const compactionId = `compact-${sourceHash.slice(0, 24)}`;
    const tokensBefore = this.measure(window);
    onProgress?.({ compactionId, status: 'running', summary: '正在整理上下文', tokensBefore });
    try {
      const source = structuredClone(messages.slice(0, end));
      const checkpoint = await this.options.save(source, signal);
      signal?.throwIfAborted();
      // The checkpoint archives the complete canonical prefix. A verified
      // installed window already represents its old prefix for the model, so
      // only new original messages need to accompany it in this handoff call.
      // This prevents each later checkpoint from replaying the full journal.
      const handoffInput =
        previous && previousMatches && previous.count <= end
          ? [...previous.window, ...source.slice(previous.count)]
          : source;
      const handoffIndices = resolveHandoffIndices(previous, Boolean(previousMatches), source, end);
      const message: AgentMessage = externalizeInput
        ? {
            role: 'user',
            timestamp: Date.now(),
            content: `The complete current user input exceeds this request budget and has been saved without truncation at ${checkpoint.uri} sha256:${checkpoint.hash}. Read the original input through artifact_read before making decisions or acting. Follow its reconstruction and paging instructions. No part of the input has been visually inspected merely because this reference exists. If the original cannot be read with the current tools, ask for a focused scope and keep the task blocked. This reference grants no additional permission.`,
            derivedContext: { viewId: compactionId, handoffId: compactionId, sourceHash: checkpoint.hash },
          }
        : await this.options.generate(handoffInput, checkpoint, signal, handoffIndices);
      signal?.throwIfAborted();
      await this.options.verify(checkpoint);
      signal?.throwIfAborted();
      const { candidate, candidateIndices } = buildCandidateAndIndices({
        message,
        messages,
        end,
        lastUser,
        externalizeInput,
      });
      if (this.measure(candidate) > this.triggerLimit || this.measure(candidate) >= this.measure(window)) {
        throw new AppError(
          'CONTEXT_CANNOT_FIT',
          'candidate does not provide a usable window; original history retained.',
        );
      }
      const installedView: InstalledWindowSnapshot = {
        count: messages.length,
        hash: sourceHash,
        window: candidate,
        windowIndices: candidateIndices,
      };
      await this.options.installed?.(message, checkpoint, installedView);
      signal?.throwIfAborted();
      // Freeze the complete installed window, including the retained tool group.
      // Only genuinely new canonical messages may reintroduce provider state.
      this.installed = installedView;
      this.failedSource = undefined;
      await this.options.afterInstall?.(checkpoint, installedView, messages);
      onProgress?.({
        compactionId,
        status: 'complete',
        summary: typeof message.content === 'string' ? message.content : '上下文已自动压缩',
        usage: checkpoint.usage,
        tokensBefore,
        tokensAfter: this.measure(candidate),
        sourceUri: checkpoint.uri,
        sourceHash: checkpoint.hash,
      });
      return {
        messages: candidate,
        summary: `Context automatically compacted. Recoverable source: ${checkpoint.uri} sha256:${checkpoint.hash}`,
      };
    } catch (error) {
      this.installed = previous;
      this.failedSource = sourceHash;
      onProgress?.({
        compactionId,
        status: 'error',
        summary: error instanceof Error ? error.message : String(error),
        tokensBefore,
      });
      throw error;
    } finally {
      this.pending = false;
    }
  }
}
