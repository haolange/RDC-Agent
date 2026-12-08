import { describe, expect, it, vi } from 'vitest';
import {
  finalizeTrace,
  upsertLoopResult,
  upsertLoopTextItem,
  upsertLoopTextItemWithResult,
  upsertLoopThinkingItem,
  upsertRuntimeToolCall,
} from './ConversationWorkTrace';
import type { ConversationWorkTrace } from '@shared/types/conversation';

const finish = (trace: ConversationWorkTrace | undefined, id: string) =>
  upsertLoopResult(trace, id, { status: 'complete', stopReason: 'tool_use', outputPhase: 'commentary' });

describe('work trace loop settlement and interaction ownership', () => {
  it('settles the screenshot sequence without ending the active turn', () => {
    let trace = finish(undefined, 'runtime-loop-15');
    trace = upsertRuntimeToolCall(trace, { id: 'plan-first', toolName: 'plan_artifact', status: 'complete' });
    trace = finish(trace, 'runtime-loop-16');
    trace = upsertRuntimeToolCall(
      trace,
      { id: 'read', toolName: 'artifact_read', status: 'complete' },
      { loopId: 'runtime-loop-16' },
    );
    expect(trace.blocks.filter((block) => block.kind === 'llm_turn').map((block) => block.status)).toEqual([
      'complete',
      'complete',
    ]);
    expect(trace.status).toBe('running');
  });

  it.each(['plan_artifact', 'ask_user'])('keeps separate %s calls at their original positions', (toolName) => {
    let trace = finish(undefined, 'loop-1');
    trace = upsertRuntimeToolCall(trace, { id: 'first', toolName, status: 'complete' });
    trace = finish(trace, 'loop-2');
    trace = upsertRuntimeToolCall(trace, { id: 'second', toolName, status: 'running' });
    const interactions = trace.blocks.filter((block) => block.kind !== 'llm_turn');
    expect(interactions).toHaveLength(2);
    expect(interactions.map((block) => block.toolCalls.map((call) => call.id))).toEqual([['first'], ['second']]);
    expect(trace.blocks.map((block) => block.kind)).toEqual([
      'llm_turn',
      interactions[0].kind,
      'llm_turn',
      interactions[1].kind,
    ]);
    const ids = trace.blocks.map((block) => block.id);
    trace = upsertRuntimeToolCall(trace, { id: 'second', toolName, status: 'complete' });
    expect(trace.blocks.map((block) => block.id)).toEqual(ids);
    expect(trace.blocks[1].status).toBe('complete');
    expect(trace.blocks[3].status).toBe('complete');
  });

  it.each(['pending', 'running'] as const)('waits for its own %s tool after model output ends', (status) => {
    let trace = upsertRuntimeToolCall(undefined, { id: 'read', toolName: 'artifact_read', status }, { loopId: 'loop' });
    trace = finish(trace, 'loop');
    expect(trace.blocks[0].status).toBe('running');
    expect(trace.blocks[0].completedAt).toBeUndefined();
    trace = upsertRuntimeToolCall(
      trace,
      { id: 'read', toolName: 'artifact_read', status: 'complete' },
      { loopId: 'loop' },
    );
    expect(trace.blocks[0].status).toBe('complete');
  });

  it('preserves tool errors when model output settles', () => {
    let trace = upsertRuntimeToolCall(
      undefined,
      { id: 'read', toolName: 'artifact_read', status: 'error', error: 'Missing artifact' },
      { loopId: 'loop' },
    );
    trace = finish(trace, 'loop');
    expect(trace.blocks[0].status).toBe('error');
    expect(trace.blocks[0].toolCalls[0].error).toBe('Missing artifact');
    expect(finalizeTrace(trace, 'stopped').status).toBe('stopped');
  });

  it('returns a block that is already settled as the same object', () => {
    let trace = upsertRuntimeToolCall(undefined, { id: 'read', toolName: 'artifact_read', status: 'complete' });
    trace = finish(trace, 'loop');
    trace = upsertRuntimeToolCall(
      trace,
      { id: 'open', toolName: 'artifact_read', status: 'running' },
      { loopId: 'next' },
    );
    const settled = finalizeTrace(trace, 'complete');
    expect(settled.blocks[0]).toBe(trace.blocks[0]);
    expect(settled.blocks.at(-1)).not.toBe(trace.blocks.at(-1));
    expect(finalizeTrace(settled, 'complete').blocks.every((block, index) => block === settled.blocks[index])).toBe(
      true,
    );
  });

  it('keeps the first settlement time and clears it on explicit streaming recovery', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
    try {
      let trace = finish(undefined, 'loop');
      expect(trace.blocks[0].completedAt).toBe(100);
      clock.mockReturnValue(200);
      trace = finish(trace, 'loop');
      expect(trace.blocks[0].completedAt).toBe(100);
      trace = upsertLoopResult(trace, 'loop', { status: 'streaming' });
      expect(trace.blocks[0].status).toBe('running');
      expect(trace.blocks[0].completedAt).toBeUndefined();
      expect(trace.blocks[0].result?.outputPhase).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  it('does not reopen a completed parent because a background child remains active', () => {
    let trace = upsertRuntimeToolCall(
      undefined,
      {
        id: 'delegate',
        toolName: 'subagent',
        status: 'complete',
        delegation: { task: 'Background analysis', profile: 'general', mode: 'background', executionId: 'child' },
      },
      { loopId: 'loop' },
    );
    trace = finish(trace, 'loop');
    expect(trace.blocks[0].status).toBe('complete');
    expect(trace.status).toBe('running');
  });
});

describe('structural sharing', () => {
  it('copies only the block an update touches and never changes the previous trace', () => {
    const ref = (index: number) => ({ protocol: 'test', providerBlockKey: `text:${index}`, contentIndex: index });
    let before = upsertLoopTextItem(undefined, 'loop-1', ref(0), 'First loop', 'commentary', 'complete');
    before = upsertLoopTextItem(before, 'loop-2', ref(1), 'Second', undefined, 'streaming');
    const frozen = JSON.stringify(before);
    const after = upsertLoopTextItem(before, 'loop-2', ref(1), 'Second loop', undefined, 'streaming');
    expect(JSON.stringify(before)).toBe(frozen);
    expect(after.blocks[0]).toBe(before.blocks[0]);
    expect(after.blocks[1]).not.toBe(before.blocks[1]);
    expect(after.blocks[1].items?.[0]).toMatchObject({ text: 'Second loop' });
  });

  it('times a thinking block from its first visible text to the moment it settles', () => {
    vi.useFakeTimers();
    try {
      const ref = { protocol: 'fixture', providerBlockKey: 'output:reasoning:0', contentIndex: 0 };
      const thinking = (text: string) => ({
        text,
        kind: 'summary' as const,
        source: 'openai-responses-summary' as const,
        visibility: 'summary' as const,
      });
      vi.setSystemTime(1_000);
      let trace = upsertLoopThinkingItem(undefined, 'loop', ref, thinking(''), 'streaming');
      vi.setSystemTime(1_200);
      trace = upsertLoopThinkingItem(trace, 'loop', ref, thinking('**Locating'), 'streaming');
      vi.setSystemTime(2_700);
      trace = upsertLoopThinkingItem(trace, 'loop', ref, thinking('**Locating images**'), 'complete');
      vi.setSystemTime(9_000);
      trace = upsertLoopThinkingItem(trace, 'loop', ref, thinking('**Locating images**'), 'complete');
      expect(trace.blocks[0]!.items?.[0]).toMatchObject({ startedAt: 1_200, completedAt: 2_700 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('times a summary that arrives whole from its loop start instead of reading as an instant', () => {
    vi.useFakeTimers();
    try {
      const ref = { protocol: 'fixture', providerBlockKey: 'output:reasoning:0', contentIndex: 0 };
      const thinking = (text: string) => ({
        text,
        kind: 'summary' as const,
        source: 'openai-responses-summary' as const,
        visibility: 'summary' as const,
      });
      vi.setSystemTime(1_000);
      let trace = upsertLoopResult(undefined, 'loop', { status: 'streaming' });
      vi.setSystemTime(4_200);
      trace = upsertLoopThinkingItem(trace, 'loop', ref, thinking('**Planning the read**'), 'complete');
      expect(trace.blocks[0]!.items?.[0]).toMatchObject({ startedAt: 1_000, completedAt: 4_200 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves the original provider phase when the host starts the next response', () => {
    const ref = { protocol: 'fixture', providerBlockKey: 'output:text:0', contentIndex: 0 };
    let trace = upsertLoopTextItem(undefined, 'loop-1', ref, 'Interim report', 'final_answer', 'complete');
    trace = upsertLoopResult(trace, 'loop-1', {
      status: 'complete',
      stopReason: 'end_turn',
      outputPhase: 'final_answer',
    });
    trace = upsertLoopTextItem(trace, 'loop-2', ref, 'Final report', 'final_answer', 'complete');
    trace = upsertLoopResult(trace, 'loop-2', {
      status: 'complete',
      stopReason: 'end_turn',
      outputPhase: 'final_answer',
    });
    const [first, second] = trace.blocks;
    expect(first!.result?.outputPhase).toBe('final_answer');
    expect(first!.items?.[0]).toMatchObject({ kind: 'text', phase: 'final_answer' });
    expect(second!.result?.outputPhase).toBe('final_answer');
    expect(second!.items?.[0]).toMatchObject({ kind: 'text', phase: 'final_answer' });
  });

  it('shares untouched toolCalls and sibling items across loop deltas while keeping previous snapshots immutable', () => {
    const ref = (index: number) => ({ protocol: 'test', providerBlockKey: `text:${index}`, contentIndex: index });
    const thinking = (text: string) => ({
      text,
      kind: 'summary' as const,
      source: 'openai-responses-summary' as const,
      visibility: 'summary' as const,
    });
    const firstRef = ref(0);
    const secondRef = ref(1);
    let initial = upsertLoopThinkingItem(undefined, 'loop-1', firstRef, thinking('Thinking'), 'complete');
    initial = upsertLoopTextItemWithResult({
      trace: initial,
      loopId: 'loop-1',
      ref: secondRef,
      text: 'Hel',
      phase: 'commentary',
      status: 'streaming',
      loopPatch: { status: 'streaming', outputPhase: 'commentary' },
    });
    const prevBlock = initial.blocks[0]!;
    const prevThinking = prevBlock.items![0]!;
    const prevText = prevBlock.items![1]!;

    const updated = upsertLoopTextItemWithResult({
      trace: initial,
      loopId: 'loop-1',
      ref: secondRef,
      text: 'Hello',
      phase: 'commentary',
      status: 'streaming',
      loopPatch: { status: 'streaming', outputPhase: 'commentary' },
    });
    const nextBlock = updated.blocks[0]!;

    expect(nextBlock.toolCalls).toBe(prevBlock.toolCalls);
    expect(nextBlock.items![0]).toBe(prevThinking);
    expect(nextBlock.items![1]).not.toBe(prevText);
    expect(prevText.kind === 'text' ? prevText.text : '').toBe('Hel');
    expect(nextBlock.items![1]?.kind === 'text' ? nextBlock.items![1].text : '').toBe('Hello');
  });
});
