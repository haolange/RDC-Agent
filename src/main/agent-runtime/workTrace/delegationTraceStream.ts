import { providerOutputRefKey } from '../../sessions/store/StoredWorkTrace';
import type { AgentEventOf } from '@shared/types/agentRuntime';
import type { TracedEvent } from './DelegatedWorkProjection';

/**
 * Streamed child output, folded before it is projected. A delegation's journal persists at the stream pace, so the
 * deltas that arrive between two persists are folded into one event. Folding is exact in content: projecting the
 * folded event gives the block that projecting each delta in turn would have given (a time the projection stamps,
 * such as when a passage first showed, is that of the persist). Only consecutive deltas of one provider block fold
 * (same event type, provider output ref and phase), and only deltas that append: a thinking delta that carries a
 * whole text or a continuation replaces the stored passage only when the projection's guard agrees, so it is
 * projected on its own. Any other event projects what is queued first.
 */
export type StreamEvent = AgentEventOf<'assistant.delta'> | AgentEventOf<'assistant.thinking_delta'>;

export function isStreamEvent(event: TracedEvent): event is StreamEvent {
  return event.type === 'assistant.delta' || event.type === 'assistant.thinking_delta';
}

/**
 * Whether a delta is worth queueing. An empty text delta and opaque or hidden thinking change nothing a trace keeps
 * (the projection returns its state as it was), so the caller drops them.
 */
export function streamChangesTrace(event: StreamEvent): boolean {
  if (event.type === 'assistant.delta') return Boolean(event.payload.text);
  const { thinking } = event.payload;
  return thinking?.kind !== 'opaque' && thinking?.visibility !== 'hidden';
}

function streamKey(event: StreamEvent): string {
  const ref = event.payload.providerOutputRef;
  const phase = event.type === 'assistant.delta' ? (event.payload.phase ?? '') : '';
  return [event.type, providerOutputRefKey(ref), ref.contentIndex, phase].join('\u0001');
}

/** A delta that only appends: text, or thinking whose artifact (if any) carries neither a text nor a continuation. */
function appends(event: StreamEvent): boolean {
  if (event.type === 'assistant.delta') return true;
  const { thinking } = event.payload;
  return !thinking?.text && !thinking?.continuation;
}

/** Whether `next` may fold into the queued delta, or the queued one must be projected first. */
export function foldsInto(queued: StreamEvent, next: StreamEvent): boolean {
  return appends(queued) && appends(next) && streamKey(queued) === streamKey(next);
}

/**
 * `next` folded into `queued`, for deltas `foldsInto` accepts. Appending thinking keeps the newest artifact the
 * deltas carried, as `mergeThinkingPayload` does one delta at a time.
 */
export function foldStreamEvent(queued: StreamEvent, next: StreamEvent): StreamEvent {
  if (queued.type === 'assistant.delta' && next.type === 'assistant.delta') {
    return { ...next, payload: { ...next.payload, text: queued.payload.text + next.payload.text } };
  }
  if (queued.type === 'assistant.thinking_delta' && next.type === 'assistant.thinking_delta') {
    const thinking = next.payload.thinking ?? queued.payload.thinking;
    return {
      ...next,
      payload: { ...next.payload, ...(thinking ? { thinking } : {}), text: queued.payload.text + next.payload.text },
    };
  }
  throw new Error(`Cannot fold ${next.type} into ${queued.type}`);
}
