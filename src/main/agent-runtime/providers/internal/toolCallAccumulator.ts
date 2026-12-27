import { type AssistantStreamBuilder, ProviderStreamProtocolError } from './AssistantStreamBuilder';
import type { ProviderOutputRef } from '../../core/types';

/* The builder owns argument text, including closed calls that a final snapshot must still verify. */
export class ToolCallAccumulator<Key> {
  private readonly calls = new Map<Key, { ref: ProviderOutputRef; open: boolean }>();

  constructor(private readonly builder: AssistantStreamBuilder) {}

  /** Number of calls started so far, open or closed. */
  get count(): number {
    return this.calls.size;
  }

  assertClosed(): void {
    for (const { ref, open } of this.calls.values()) {
      if (open)
        throw new ProviderStreamProtocolError(
          'PROVIDER_STREAM_TRUNCATED',
          ref,
          'Provider left a tool call unfinished.',
        );
    }
  }

  isOpen(key: Key): boolean {
    return this.calls.get(key)?.open === true;
  }

  complete(key: Key, ref: ProviderOutputRef, id: string, name: string, args?: string): void {
    const closed = this.calls.get(key)?.open === false;
    if (closed) this.checkChannel(key, ref);
    else this.open(key, ref, id, name);
    this.builder.confirmToolCall(ref, args, id, name);
    if (!closed) this.close(key, ref);
  }

  /** Starts a call the wire announces exactly once; a second announcement is a violation the builder reports. */
  start(key: Key, ref: ProviderOutputRef, id: string, name: string): void {
    this.builder.startToolCall(ref, id, name);
    this.calls.set(key, { ref, open: true });
  }

  /** Starts the call on first sight; a later sighting only fills an id or name the start lacked. */
  open(key: Key, ref: ProviderOutputRef, id: string, name: string): void {
    this.checkChannel(key, ref);
    if (this.calls.has(key)) this.builder.updateToolCall(ref, id, name);
    else this.start(key, ref, id, name);
  }

  /** Appends argument text: one streamed fragment of the JSON arguments, or all of them at once. */
  appendArguments(key: Key, ref: ProviderOutputRef, text: string): void {
    if (!text) return;
    this.checkChannel(key, ref);
    this.builder.appendToolCallArgs(ref, text);
  }

  private checkChannel(key: Key, ref: ProviderOutputRef): void {
    const call = this.calls.get(key);
    if (call && call.ref.contentIndex !== ref.contentIndex)
      throw new ProviderStreamProtocolError(
        'PROVIDER_STREAM_CHANNEL_COLLISION',
        ref,
        'Tool call changed output channel.',
      );
  }

  close(key: Key, ref: ProviderOutputRef): void {
    this.checkChannel(key, ref);
    this.builder.endToolCall(ref);
    this.calls.set(key, { ref, open: false });
  }

  /** A call the wire delivers whole in one frame: started, given its arguments and closed at once. */
  addComplete(key: Key, ref: ProviderOutputRef, id: string, name: string, argumentsText: string): void {
    this.start(key, ref, id, name);
    this.appendArguments(key, ref, argumentsText);
    this.close(key, ref);
  }
}
