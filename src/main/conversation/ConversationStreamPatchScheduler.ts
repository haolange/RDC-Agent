import { STREAM_PERSIST_INTERVAL_MS } from '../runtime/streamPersistInterval';
import type { MessageUpdateType } from '@shared/conversation/messageUpdateEvent';
import type { ConversationMessage } from '@shared/types/conversation';

type TimerHandle = ReturnType<typeof setTimeout>;

export interface ConversationStreamPatchCommitOptions {
  persist: boolean;
  publishTrace: boolean;
  emit: boolean;
}

export interface ConversationStreamPatchCommit {
  type: MessageUpdateType;
  patch: Partial<ConversationMessage>;
  options: ConversationStreamPatchCommitOptions;
}

interface ConversationStreamPatchSchedulerOptions {
  commit: (commit: ConversationStreamPatchCommit) => void;
  textFlushMs?: number;
  traceFlushMs?: number;
  persistFlushMs?: number;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimer?: (timer: TimerHandle) => void;
}

interface FlushPendingOptions {
  forcePersist?: boolean;
  publishTrace?: boolean;
  /** When false, persist pending patches without broadcasting to the renderer. */
  emit?: boolean;
}

const DEFAULT_TEXT_FLUSH_MS = 48;
/** Trace projection rebuild is expensive; keep UI responsive during streams. */
const DEFAULT_TRACE_FLUSH_MS = 160;

export class ConversationStreamPatchScheduler {
  private readonly commit: (commit: ConversationStreamPatchCommit) => void;
  private readonly textFlushMs: number;
  private readonly traceFlushMs: number;
  private readonly persistFlushMs: number;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delayMs: number) => TimerHandle;
  private readonly clearTimer: (timer: TimerHandle) => void;

  private pendingTextPatch: Partial<ConversationMessage> | null = null;
  private pendingTracePatch: Partial<ConversationMessage> | null = null;
  private pendingTracePublish = false;
  private textTimer: TimerHandle | null = null;
  private traceTimer: TimerHandle | null = null;
  private lastPersistedAt = 0;
  private closed = false;

  constructor(options: ConversationStreamPatchSchedulerOptions) {
    this.commit = options.commit;
    this.textFlushMs = options.textFlushMs ?? DEFAULT_TEXT_FLUSH_MS;
    this.traceFlushMs = options.traceFlushMs ?? DEFAULT_TRACE_FLUSH_MS;
    this.persistFlushMs = options.persistFlushMs ?? STREAM_PERSIST_INTERVAL_MS;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  queueText(patch: Partial<ConversationMessage>): void {
    if (this.closed) return;
    this.pendingTextPatch = {
      ...this.pendingTextPatch,
      ...patch,
    };
    if (!this.textTimer) {
      this.textTimer = this.setTimer(() => this.flushText(false), this.textFlushMs);
    }
  }

  queueTrace(patch: Partial<ConversationMessage>, options?: { publishTrace?: boolean }): void {
    if (this.closed) return;
    this.pendingTracePatch = {
      ...this.pendingTracePatch,
      ...patch,
    };
    this.pendingTracePublish = this.pendingTracePublish || Boolean(options?.publishTrace);
    if (!this.traceTimer) {
      this.traceTimer = this.setTimer(() => this.flushTrace(false, this.pendingTracePublish), this.traceFlushMs);
    }
  }

  commitImmediate(
    type: MessageUpdateType,
    patch: Partial<ConversationMessage>,
    options: Partial<ConversationStreamPatchCommitOptions> = {},
  ): void {
    if (this.closed) return;
    this.flushPending({ forcePersist: false, publishTrace: options.publishTrace ?? true });
    const persist = options.persist ?? true;
    this.commit({
      type,
      patch,
      options: {
        persist,
        publishTrace: options.publishTrace ?? true,
        emit: options.emit ?? true,
      },
    });
    if (persist) {
      this.lastPersistedAt = this.now();
    }
  }

  commitTerminal(
    type: MessageUpdateType,
    patch: Partial<ConversationMessage>,
    options: Partial<ConversationStreamPatchCommitOptions> = {},
  ): void {
    if (this.closed) return;
    this.flushPending({ forcePersist: true, publishTrace: true });
    this.commit({
      type,
      patch,
      options: {
        persist: options.persist ?? true,
        publishTrace: options.publishTrace ?? true,
        emit: options.emit ?? true,
      },
    });
    if (options.persist ?? true) this.lastPersistedAt = this.now();
    this.close();
  }

  flushPending(options: FlushPendingOptions = {}): void {
    if (this.closed) return;
    const emit = options.emit ?? true;
    this.flushText(Boolean(options.forcePersist), emit);
    this.flushTrace(Boolean(options.forcePersist), options.publishTrace ?? this.pendingTracePublish, emit);
  }

  close(): void {
    if (this.textTimer) {
      this.clearTimer(this.textTimer);
      this.textTimer = null;
    }
    if (this.traceTimer) {
      this.clearTimer(this.traceTimer);
      this.traceTimer = null;
    }
    this.pendingTextPatch = null;
    this.pendingTracePatch = null;
    this.pendingTracePublish = false;
    this.closed = true;
  }

  private flushText(forcePersist: boolean, emit = true): void {
    if (this.textTimer) {
      this.clearTimer(this.textTimer);
      this.textTimer = null;
    }
    if (!this.pendingTextPatch) {
      return;
    }
    const patch = this.pendingTextPatch;
    this.pendingTextPatch = null;
    const persist = forcePersist || this.shouldPersist();
    this.commit({
      type: 'message_patched',
      patch,
      options: {
        persist,
        publishTrace: false,
        emit,
      },
    });
    if (persist) {
      this.lastPersistedAt = this.now();
    }
  }

  private flushTrace(forcePersist: boolean, publishTrace: boolean, emit = true): void {
    if (this.traceTimer) {
      this.clearTimer(this.traceTimer);
      this.traceTimer = null;
    }
    if (!this.pendingTracePatch) {
      return;
    }
    const patch = this.pendingTracePatch;
    this.pendingTracePatch = null;
    this.pendingTracePublish = false;
    const persist = forcePersist || this.shouldPersist();
    this.commit({
      type: 'message_patched',
      patch,
      options: {
        persist,
        publishTrace: publishTrace && emit,
        emit,
      },
    });
    if (persist) {
      this.lastPersistedAt = this.now();
    }
  }

  private shouldPersist(): boolean {
    return this.now() - this.lastPersistedAt >= this.persistFlushMs;
  }
}
