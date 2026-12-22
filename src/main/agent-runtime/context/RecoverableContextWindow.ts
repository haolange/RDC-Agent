import { AppError } from '@shared/errors/appError';
import { hashScopedResource } from '../../runtime/ScopedResourceResolver';
import { TRANSIENT_CATEGORIES } from '../agent/ErrorClassification';
import { classifyRecoveryCategory } from '../agent/ErrorRecovery';
import type { AgentMessage } from '../core/types';
import type { CompressResult } from '../agent/ContextManager';

/** Fraction of the trigger budget retained as raw recent tail messages after compaction. */
export const COMPACTION_RETAIN_TAIL_RATIO = 0.25;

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
  /** Estimates tokens occupied by `window.slice(startIndex)` for budget-based tail retention. */
  tailTokens?: (window: AgentMessage[], startIndex: number) => number;
  /** Receives each installed window with the occupancy it was accepted at, in `measureOccupancy` units. */
  adoptOccupancy?: (window: AgentMessage[], occupancy: number) => void;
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

/** Where canonical index `start` sits in the model window; -1 inside the part an installed view summarized. */
function windowIndexOf(previous: InstalledWindowSnapshot | undefined, start: number): number {
  if (!previous) return start;
  return start >= previous.count ? previous.window.length + (start - previous.count) : -1;
}

function previousUnitStart(messages: readonly AgentMessage[], end: number): number {
  let start = end - 1;
  while (start > 0 && messages[start]?.role === 'toolResult') start -= 1;
  return start;
}

function selectRetainedTailStart(input: {
  messages: AgentMessage[];
  tailBudget: number;
  measureTail: (start: number) => number;
}): {
  end: number;
  minimalEnd: number;
  lastUser: number;
  externalizeInput: boolean;
} {
  const { messages, tailBudget, measureTail } = input;
  const externalizeInput = messages.length === 1 && messages[0]?.role === 'user';
  if (externalizeInput) return { end: 1, minimalEnd: 1, lastUser: -1, externalizeInput: true };

  const minimalEnd = previousUnitStart(messages, messages.length);
  if (minimalEnd === 0) {
    throw new AppError('CONTEXT_CANNOT_FIT', 'current tool group exceeds the request budget; nothing was removed.');
  }

  let end = minimalEnd;
  while (end > 1) {
    const prev = previousUnitStart(messages, end);
    if (prev <= 0 || measureTail(prev) > tailBudget) break;
    end = prev;
  }

  // The person's own latest message is pinned; a host-authored prompt (an Execute button's handoff, a recovery
  // continuation) is not their words, and the approved plan it points at is re-stated by its own runtime segment.
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === 'user' && !message.derivedContext && !message.hostOrigin) {
      lastUser = i;
      break;
    }
  }
  return { end, minimalEnd, lastUser, externalizeInput: false };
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
  /**
   * The history prefix last found to match the installed view's hash, message by message. History is not changed
   * once appended, so a request whose prefix holds the same message objects matches without hashing it again.
   */
  private verifiedPrefix: { view: InstalledWindowSnapshot; messages: readonly AgentMessage[] } | undefined;

  constructor(private readonly options: RecoverableContextWindowOptions) {}

  /** Whether the history begins with the messages the view was made from. */
  private matchesView(view: InstalledWindowSnapshot, messages: readonly AgentMessage[]): boolean {
    const verified = this.verifiedPrefix;
    if (
      verified?.view === view &&
      messages.length >= view.count &&
      verified.messages.every((message, index) => messages[index] === message)
    ) {
      return true;
    }
    const prefix = messages.slice(0, view.count);
    if (hashScopedResource(prefix) !== view.hash) return false;
    this.verifiedPrefix = { view, messages: prefix };
    return true;
  }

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

  /**
   * The retained tail was chosen by `tailTokens`, so the candidate keeps that count for it; only the summary and
   * pinned input ahead of it are measured afresh. Without that count the whole candidate is measured.
   */
  private occupancyOf(candidate: AgentMessage[], tailLength: number, tailTokens: number | undefined): number {
    if (tailTokens === undefined) return this.measure(candidate);
    return this.measure(candidate.slice(0, candidate.length - tailLength)) + tailTokens;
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
      if (restored && restored.count <= messages.length && this.matchesView(restored, messages)) {
        this.installed = restored;
      }
    }
    const previous = this.installed;
    const matchedPrevious = previous && this.matchesView(previous, messages) ? previous : undefined;
    const window = matchedPrevious
      ? [...matchedPrevious.window, ...messages.slice(matchedPrevious.count)]
      : [...messages];
    if (this.measure(window) <= this.triggerLimit) return { messages: window };
    if (this.pending) throw new AppError('CONTEXT_COMPACTION_BUSY', 'wait for the current checkpoint.');
    const sourceHash = hashScopedResource(messages);
    if (this.failedSource === sourceHash)
      throw new AppError(
        'CONTEXT_CANNOT_FIT',
        'unchanged source previously failed compaction; explicit recovery required.',
      );

    // Retain up to 25% of trigger budget in raw recent messages without splitting tool groups, plus the latest user input.
    const tailBudget = Math.max(0, Math.floor(this.triggerLimit * COMPACTION_RETAIN_TAIL_RATIO));
    const countedTail = (start: number): number | undefined => {
      const windowIndex = windowIndexOf(matchedPrevious, start);
      return windowIndex >= 0 ? this.options.tailTokens?.(window, windowIndex) : undefined;
    };
    const measureTail = (start: number): number => countedTail(start) ?? this.options.estimate(messages.slice(start));
    const { end, minimalEnd, lastUser, externalizeInput } = selectRetainedTailStart({
      messages,
      tailBudget,
      measureTail,
    });
    const splitCandidates = end < minimalEnd ? [end, minimalEnd] : [end];
    this.pending = true;
    const compactionId = `compact-${sourceHash.slice(0, 24)}`;
    const tokensBefore = this.measure(window);
    onProgress?.({ compactionId, status: 'running', summary: '正在整理上下文', tokensBefore });
    try {
      for (let attempt = 0; attempt < splitCandidates.length; attempt += 1) {
        const currentEnd = splitCandidates[attempt]!;
        const source = structuredClone(messages.slice(0, currentEnd));
        const checkpoint = await this.options.save(source, signal);
        signal?.throwIfAborted();
        const handoffInput =
          matchedPrevious && matchedPrevious.count <= currentEnd
            ? [...matchedPrevious.window, ...source.slice(matchedPrevious.count)]
            : source;
        const handoffIndices = resolveHandoffIndices(matchedPrevious, Boolean(matchedPrevious), source, currentEnd);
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
          end: currentEnd,
          lastUser,
          externalizeInput,
        });
        const occupancy = this.occupancyOf(candidate, messages.length - currentEnd, countedTail(currentEnd));
        if (occupancy > this.triggerLimit || occupancy >= tokensBefore) {
          if (attempt + 1 < splitCandidates.length) continue;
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
        this.installed = installedView;
        this.verifiedPrefix = { view: installedView, messages: [...messages] };
        this.failedSource = undefined;
        await this.options.afterInstall?.(checkpoint, installedView, messages);
        onProgress?.({
          compactionId,
          status: 'complete',
          summary: typeof message.content === 'string' ? message.content : '上下文已自动压缩',
          usage: checkpoint.usage,
          tokensBefore,
          tokensAfter: occupancy,
          sourceUri: checkpoint.uri,
          sourceHash: checkpoint.hash,
        });
        this.options.adoptOccupancy?.(candidate, occupancy);
        return {
          messages: candidate,
          summary: `Context automatically compacted. Recoverable source: ${checkpoint.uri} sha256:${checkpoint.hash}`,
        };
      }
      throw new AppError(
        'CONTEXT_CANNOT_FIT',
        'candidate does not provide a usable window; original history retained.',
      );
    } catch (error) {
      this.installed = previous;
      // A passing provider failure says nothing about the content, so the turn's recovery may ask again.
      if (!TRANSIENT_CATEGORIES.has(classifyRecoveryCategory(error as Error))) this.failedSource = sourceHash;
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
