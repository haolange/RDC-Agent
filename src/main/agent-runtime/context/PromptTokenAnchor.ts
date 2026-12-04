import { hashScopedResource } from '../../runtime/ScopedResourceResolver';
import type { AgentMessage, Message } from '../core/types';

export interface PromptTokenAnchorDeps {
  /** Estimates durable `AgentMessage[]` tokens via the runtime tokenizer. */
  estimateMessages: (messages: AgentMessage[]) => number;
  /** Estimates converted LLM `Message[]` tokens via the runtime tokenizer. */
  estimateLlmMessages: (messages: Message[]) => number;
  /** Converts durable `AgentMessage[]` into the LLM message array so trailing ephemeral blocks can be sliced cleanly. */
  convertToLlm: (messages: AgentMessage[]) => Message[];
  /** Current local estimate of fixed prompt overhead (system prompt + permission reserve + active tool schemas). */
  estimateOverhead: () => number;
}

interface AnchoredWindowState {
  window: AgentMessage[];
  messageHashes: string[];
  durableInputTokens: number;
  overheadAtAnchor: number;
}

interface PendingAnchoredRequest {
  requestId: string;
  window: AgentMessage[];
  ephemeralTokens: number;
  overhead: number;
}

interface LastTransformState {
  window: AgentMessage[];
  convertedCount: number;
}

const PREFIX_HISTORY_MAX = 64;

/**
 * Anchors prompt token prediction directly to the provider's latest reported `inputTokens`
 * for the active durable window, adding only local estimates for appended tail messages,
 * trailing ephemeral instructions, and dynamic tool-schema deltas.
 */
export class PromptTokenAnchor {
  private anchor: AnchoredWindowState | undefined;
  private pendingRequest: PendingAnchoredRequest | undefined;
  private lastTransform: LastTransformState | undefined;
  private readonly prefixHistory: AnchoredWindowState[] = [];
  private readonly messageHashes = new WeakMap<AgentMessage, string>();

  constructor(private readonly deps: PromptTokenAnchorDeps) {}

  private hashMessage(message: AgentMessage): string {
    const cached = this.messageHashes.get(message);
    if (cached !== undefined) return cached;
    const computed = hashScopedResource(message);
    this.messageHashes.set(message, computed);
    return computed;
  }

  private matchesPrefix(window: readonly AgentMessage[], observed: AnchoredWindowState): boolean {
    if (window.length < observed.window.length) return false;
    for (let i = 0; i < observed.window.length; i += 1) {
      const current = window[i];
      const expected = observed.window[i];
      if (!current || !expected) return false;
      if (current === expected) continue;
      if (this.hashMessage(current) !== observed.messageHashes[i]) return false;
    }
    return true;
  }

  /** Whether an observed provider `inputTokens` anchor has been established for this slot. */
  hasAnchor(): boolean {
    return this.anchor !== undefined;
  }

  /** Whether the anchor currently matches the leading prefix of `window`. */
  isAnchoredTo(window: readonly AgentMessage[]): boolean {
    return this.anchor !== undefined && this.matchesPrefix(window, this.anchor);
  }

  /**
   * Predicts total prompt tokens (`system + permissions + tools + durable window`) for `window`.
   * Falls back to full local estimation when no anchor exists or the prefix changed (e.g. compaction).
   */
  predictWindowPromptTokens(window: AgentMessage[]): number {
    const anchor = this.anchor;
    if (anchor && this.matchesPrefix(window, anchor)) {
      const tail = window.slice(anchor.window.length);
      const tailTokens = tail.length > 0 ? this.deps.estimateMessages(tail) : 0;
      const overheadDelta = this.deps.estimateOverhead() - anchor.overheadAtAnchor;
      return Math.max(0, anchor.durableInputTokens + overheadDelta + tailTokens);
    }
    const messagesTokens = window.length > 0 ? this.deps.estimateMessages(window) : 0;
    return this.deps.estimateOverhead() + messagesTokens;
  }

  /**
   * Estimates tokens occupied by `window.slice(startIndex)` using provider-observed request boundaries
   * when available, falling back to local estimation when no observed prefix covers `startIndex`.
   */
  estimateTailTokens(window: AgentMessage[], startIndex: number): number {
    if (startIndex <= 0) return window.length > 0 ? this.deps.estimateMessages(window) : 0;
    if (startIndex >= window.length) return 0;
    const localTail = (): number => {
      const tail = window.slice(startIndex);
      return tail.length > 0 ? this.deps.estimateMessages(tail) : 0;
    };
    const anchor = this.anchor;
    if (!anchor || !this.matchesPrefix(window, anchor)) return localTail();
    let best: AnchoredWindowState | undefined;
    for (let i = this.prefixHistory.length - 1; i >= 0; i -= 1) {
      const candidate = this.prefixHistory[i];
      if (!candidate || candidate.window.length > startIndex) continue;
      if (this.matchesPrefix(window, candidate)) {
        best = candidate;
        break;
      }
    }
    if (!best) return localTail();
    const total = this.predictWindowPromptTokens(window);
    const gap = window.slice(best.window.length, startIndex);
    const gapTokens = gap.length > 0 ? this.deps.estimateMessages(gap) : 0;
    const overheadDelta = this.deps.estimateOverhead() - best.overheadAtAnchor;
    const prefixAtStart = Math.max(0, best.durableInputTokens + overheadDelta + gapTokens);
    return Math.max(0, total - prefixAtStart);
  }

  /** Records the durable window produced by `transformContext` and its post-`convertToLlm` message count. */
  recordTransformResult(window: AgentMessage[]): void {
    const snapshot = [...window];
    this.lastTransform = {
      window: snapshot,
      convertedCount: this.deps.convertToLlm(snapshot).length,
    };
  }

  /**
   * Predicts total prompt tokens for `llmMessages` (after `convertToLlm` and any appended
   * ephemeral instruction) using the active durable window anchor when available.
   */
  predictForLlmMessages(llmMessages: Message[]): number {
    const last = this.lastTransform;
    if (!last) {
      const messageTokens = llmMessages.length > 0 ? this.deps.estimateLlmMessages(llmMessages) : 0;
      return this.deps.estimateOverhead() + messageTokens;
    }
    const convertedCount = Math.min(last.convertedCount, llmMessages.length);
    const ephemeralTail = llmMessages.slice(convertedCount);
    const ephemeralTokens = ephemeralTail.length > 0 ? this.deps.estimateLlmMessages(ephemeralTail) : 0;
    return this.predictWindowPromptTokens(last.window) + ephemeralTokens;
  }

  /** Snapshots the durable window and trailing ephemeral estimate for a committed request before sending. */
  recordCommittedRequest(requestId: string, requestMessages: Message[]): void {
    const last = this.lastTransform;
    if (!last) return;
    const convertedCount = Math.min(last.convertedCount, requestMessages.length);
    const ephemeralTail = requestMessages.slice(convertedCount);
    this.pendingRequest = {
      requestId,
      window: last.window,
      ephemeralTokens: ephemeralTail.length > 0 ? this.deps.estimateLlmMessages(ephemeralTail) : 0,
      overhead: this.deps.estimateOverhead(),
    };
  }

  /**
   * Anchors future predictions to the provider's reported `inputTokens` after subtracting
   * trailing non-durable ephemeral tokens. Ignores non-positive reports without corrupting state.
   */
  observeResponseUsage(requestId: string, reportedInputTokens: number): void {
    const pending = this.pendingRequest;
    if (!pending || pending.requestId !== requestId) return;
    this.pendingRequest = undefined;
    if (!Number.isFinite(reportedInputTokens) || reportedInputTokens <= 0) return;
    this.setAnchor(pending.window, Math.max(0, reportedInputTokens - pending.ephemeralTokens), pending.overhead);
  }

  /**
   * Compaction installed `window` in place of the anchored one. Its occupancy was measured from the provider's
   * count of the retained tail, so predictions continue from it instead of a full local estimate. Without a
   * provider response there is nothing to carry over.
   */
  adoptWindow(window: AgentMessage[], promptTokens: number): void {
    if (!this.anchor) return;
    this.setAnchor([...window], promptTokens, this.deps.estimateOverhead());
  }

  private setAnchor(window: AgentMessage[], durableInputTokens: number, overheadAtAnchor: number): void {
    const nextAnchor: AnchoredWindowState = {
      window,
      messageHashes: window.map((message) => this.hashMessage(message)),
      durableInputTokens,
      overheadAtAnchor,
    };
    this.anchor = nextAnchor;
    const lastPrefix = this.prefixHistory.at(-1);
    if (lastPrefix && lastPrefix.window.length === nextAnchor.window.length) {
      this.prefixHistory[this.prefixHistory.length - 1] = nextAnchor;
    } else {
      this.prefixHistory.push(nextAnchor);
      if (this.prefixHistory.length > PREFIX_HISTORY_MAX) this.prefixHistory.shift();
    }
  }
}
