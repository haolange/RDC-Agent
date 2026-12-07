import { afterEach, expect, it, vi } from 'vitest';
import { createDelegatedProjectionState, projectDelegatedEvent } from './DelegatedWorkProjection';
import { foldStreamEvent, foldsInto, type StreamEvent } from './delegationTraceStream';
import type { AgentEventPayloadMap } from '@shared/types/agentRuntime';
import type { ThinkingArtifact } from '@shared/types/reasoning';

afterEach(() => {
  vi.useRealTimers();
});

const ref = { protocol: 'test', providerBlockKey: 'thinking:0', contentIndex: 0 };
const summary: ThinkingArtifact = { kind: 'summary', source: 'unknown', visibility: 'summary' };
const raw: ThinkingArtifact = { kind: 'raw', source: 'unknown', visibility: 'raw-collapsed' };

function thinking(payload: Omit<AgentEventPayloadMap['assistant.thinking_delta'], 'providerOutputRef'>): StreamEvent {
  return {
    id: 'delta',
    type: 'assistant.thinking_delta',
    timestamp: 1,
    payload: { ...payload, providerOutputRef: ref },
  };
}

it('folds any run of thinking deltas into what projecting each delta in turn gives', () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const deltas = [
    thinking({ text: 'Plain, ' }),
    thinking({ text: 'then summarised, ', thinking: summary }),
    thinking({ text: 'more. ' }),
    // A whole text shorter than the stored passage, which the projection keeps.
    thinking({ text: '', thinking: { ...summary, text: 'Short.' } }),
    thinking({ text: 'Appended. ' }),
    thinking({ text: '', thinking: { ...raw, text: '' } }),
    thinking({ text: 'Raw tail.', thinking: raw }),
    thinking({ text: ' End.' }),
  ];
  const oneByOne = deltas.reduce(projectDelegatedEvent, createDelegatedProjectionState());
  // A persist interval can end anywhere in the run; queue and fold as the store does for each split of it.
  for (const interval of [1, 2, 3, deltas.length]) {
    let state = createDelegatedProjectionState();
    let pending: StreamEvent | null = null;
    deltas.forEach((delta, index) => {
      if (pending && !foldsInto(pending, delta)) {
        state = projectDelegatedEvent(state, pending);
        pending = null;
      }
      pending = pending ? foldStreamEvent(pending, delta) : delta;
      if ((index + 1) % interval === 0) {
        state = projectDelegatedEvent(state, pending);
        pending = null;
      }
    });
    if (pending) state = projectDelegatedEvent(state, pending);
    expect(state.trace.blocks).toEqual(oneByOne.trace.blocks);
  }
});
