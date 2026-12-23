import { describe, expect, it } from 'vitest';
import {
  attachRuntimeHookDiagnostic,
  finalizeTrace,
  upsertWorkBlock,
  upsertRuntimeToolApproval,
  upsertRuntimeToolCall,
  upsertLoopThinkingItem,
} from '../agent-runtime/workTrace/ConversationWorkTrace';
import { readStoredWorkTrace, sanitizeStoredWorkTrace } from '../sessions/store/StoredWorkTrace';
import { applyPlanReviewRequested } from './ConversationPlanReviewEvents';

describe('ConversationService work trace tool approvals', () => {
  it('keeps a question owned by the model loop across later updates', () => {
    let trace = upsertRuntimeToolCall(
      undefined,
      { id: 'ask', toolName: 'ask_user', status: 'pending' },
      { loopId: 'loop' },
    );
    trace = upsertRuntimeToolCall(trace, {
      id: 'ask',
      toolName: 'ask_user',
      status: 'running',
      userInputQuestions: [{ questionId: 'q', prompt: 'Proceed?', options: [], allowFreeform: true }],
    });
    expect(trace.blocks.map((block) => [block.id, block.parentLoopId])).toEqual([
      ['loop', undefined],
      ['runtime-user-input-ask', 'loop'],
    ]);
    expect(trace.blocks[1].toolCalls[0].displayOrder).toBe(1);
  });
  it('preserves the real execution start and terminal status under late declarations', () => {
    let trace = upsertRuntimeToolCall(undefined, {
      id: 'call',
      toolName: 'read_file',
      status: 'pending',
      startedAt: 100,
    });
    trace = upsertRuntimeToolCall(trace, {
      id: 'call',
      toolName: 'read_file',
      status: 'running',
      executionStartedAt: 500,
    });
    trace = upsertRuntimeToolCall(trace, {
      id: 'call',
      toolName: 'read_file',
      status: 'pending',
      argsPreview: 'complete args',
    });
    expect(trace.blocks[0].toolCalls[0]).toMatchObject({
      status: 'running',
      startedAt: 100,
      executionStartedAt: 500,
      argsPreview: 'complete args',
    });
    trace = upsertRuntimeToolCall(trace, { id: 'call', toolName: 'read_file', status: 'complete', completedAt: 800 });
    trace = upsertRuntimeToolCall(trace, {
      id: 'call',
      toolName: 'read_file',
      status: 'running',
      executionStartedAt: 900,
    });
    expect(sanitizeStoredWorkTrace(trace)?.blocks[0].toolCalls[0]).toMatchObject({
      status: 'complete',
      executionStartedAt: 500,
      completedAt: 800,
    });
  });
  it('associates multiple Hook events by exact tool ID without changing tool status', () => {
    let trace = upsertRuntimeToolCall(undefined, { id: 'tool-a', toolName: 'shell.command', status: 'complete' });
    trace = upsertRuntimeToolCall(trace, { id: 'tool-b', toolName: 'shell.command', status: 'complete' });
    const first = {
      id: 'event-1',
      code: 'hook.completed',
      severity: 'info' as const,
      message: 'Hook audit: completed',
      timestamp: 100,
    };
    const second = {
      id: 'event-2',
      code: 'hook.failed',
      severity: 'warning' as const,
      message: 'Hook audit: failed',
      timestamp: 101,
    };
    trace = attachRuntimeHookDiagnostic(trace, 'tool-b', first)!;
    trace = attachRuntimeHookDiagnostic(trace, 'tool-b', second)!;
    trace = attachRuntimeHookDiagnostic(trace, 'tool-b', first)!;
    expect(attachRuntimeHookDiagnostic(trace, 'missing', first)).toBeNull();
    const calls = trace.blocks.flatMap((block) => block.toolCalls);
    expect(calls.find((call) => call.id === 'tool-a')?.hookDiagnostics).toBeUndefined();
    expect(calls.find((call) => call.id === 'tool-b')).toMatchObject({
      status: 'complete',
      hookDiagnostics: [first, second],
    });
    expect(sanitizeStoredWorkTrace(trace)).not.toBeNull();
    const invalid = structuredClone(trace);
    invalid.blocks[0].toolCalls[1].hookDiagnostics![0].timestamp = Number.NaN;
    expect(sanitizeStoredWorkTrace(invalid)).toBeNull();
  });

  it('preserves diagnostic severity only on diagnostic blocks', () => {
    const diagnosticTrace = {
      status: 'complete' as const,
      updatedAt: 100,
      blocks: [
        {
          id: 'route-warning',
          kind: 'diagnostic' as const,
          title: 'Tool calling unsupported',
          status: 'complete' as const,
          diagnosticSeverity: 'warning' as const,
          toolCalls: [],
          startedAt: 90,
          completedAt: 100,
        },
      ],
    };

    expect(sanitizeStoredWorkTrace(diagnosticTrace)?.blocks[0].diagnosticSeverity).toBe('warning');
    expect(
      sanitizeStoredWorkTrace({
        ...diagnosticTrace,
        blocks: [{ ...diagnosticTrace.blocks[0], kind: 'reasoning' as const }],
      }),
    ).toBeNull();
  });

  it('preserves source refs and rejects a persisted cross-channel collision', () => {
    const thinkingRef = {
      protocol: 'anthropic-messages',
      responseId: 'msg-1',
      providerBlockKey: 'content:0',
      sourceIndex: 0,
      contentIndex: 0,
    };
    const textRef = {
      protocol: 'anthropic-messages',
      responseId: 'msg-1',
      providerBlockKey: 'content:1',
      sourceIndex: 1,
      contentIndex: 1,
    };
    const toolRef = {
      protocol: 'anthropic-messages',
      responseId: 'msg-1',
      providerBlockKey: 'content:2',
      sourceIndex: 2,
      itemId: 'tool-1',
      contentIndex: 2,
    };
    const trace = {
      status: 'complete' as const,
      updatedAt: 100,
      blocks: [
        {
          id: 'runtime-loop-1',
          kind: 'llm_turn' as const,
          title: 'LLM turn',
          status: 'complete' as const,
          items: [
            {
              kind: 'thinking' as const,
              providerOutputRef: thinkingRef,
              thinking: {
                text: 'reasoning',
                kind: 'raw' as const,
                source: 'anthropic-thinking' as const,
                visibility: 'raw-collapsed' as const,
              },
              status: 'complete' as const,
              displayOrder: 1,
            },
            {
              kind: 'text' as const,
              providerOutputRef: textRef,
              text: 'answer',
              phase: 'final_answer' as const,
              status: 'complete' as const,
              displayOrder: 2,
            },
          ],
          result: {
            status: 'complete' as const,
            outputPhase: 'final_answer' as const,
            providerOutputRefs: [textRef],
            toolCallIds: ['tool-1'],
          },
          toolCalls: [
            {
              id: 'tool-1',
              toolName: 'read_file',
              status: 'complete' as const,
              providerOutputRef: toolRef,
              startedAt: 90,
              completedAt: 100,
            },
          ],
          startedAt: 80,
          completedAt: 100,
        },
      ],
    };

    expect(sanitizeStoredWorkTrace(trace)).not.toBeNull();
    expect(
      sanitizeStoredWorkTrace({
        ...trace,
        blocks: [
          {
            ...trace.blocks[0],
            result: { ...trace.blocks[0].result, providerOutputRefs: [thinkingRef] },
          },
        ],
      }),
    ).toBeNull();
    const [thinkingItem, textItem] = trace.blocks[0].items;
    expect(
      sanitizeStoredWorkTrace({
        ...trace,
        blocks: [
          {
            ...trace.blocks[0],
            items: [{ ...thinkingItem, thinking: { ...thinkingItem.thinking, kind: 'condensed' } }, textItem],
          },
        ],
      } as unknown as Parameters<typeof sanitizeStoredWorkTrace>[0]),
    ).toBeNull();
  });

  it('reads a process record in the older single-thinking shape as discarded, not as a trace', () => {
    const legacy = {
      status: 'complete' as const,
      updatedAt: 100,
      blocks: [
        {
          id: 'loop',
          kind: 'llm_turn' as const,
          title: 'LLM turn',
          status: 'complete' as const,
          toolCalls: [],
          startedAt: 1,
          thinking: { text: 'old', kind: 'raw', source: 'unknown', visibility: 'raw-collapsed' },
        },
      ],
    } as unknown as Parameters<typeof readStoredWorkTrace>[0];
    expect(readStoredWorkTrace(legacy, 'conversation.jsonl')).toEqual({ workTrace: null, workTraceDiscarded: true });
    expect(readStoredWorkTrace(null, 'conversation.jsonl')).toEqual({ workTrace: null });
  });

  it('nests approval.requested and approval.answered under the matching tool call', () => {
    let trace = upsertRuntimeToolCall(undefined, {
      id: 'tool-web-search',
      toolName: 'web_search',
      status: 'pending',
      argsPreview: JSON.stringify({ query: 'latest Claude news' }),
      startedAt: 100,
    });

    trace = upsertRuntimeToolApproval(trace, {
      approvalId: 'tool-approval-tool-web-search',
      toolCallId: 'tool-web-search',
      toolName: 'web_search',
      status: 'pending',
      reason: 'Network tool "web_search" requires approval in the current permission mode.',
      risk: 'medium',
      reviewer: 'auto_review',
      reviewMethod: 'model',
    });

    expect(trace.blocks).toHaveLength(1);
    expect(trace.blocks.some((block) => block.kind === 'approval')).toBe(false);
    const pendingCall = trace.blocks[0].toolCalls[0];
    expect(pendingCall).toMatchObject({
      id: 'tool-web-search',
      toolName: 'web_search',
      status: 'pending',
      approval: {
        approvalId: 'tool-approval-tool-web-search',
        status: 'pending',
        reason: 'Network tool "web_search" requires approval in the current permission mode.',
        risk: 'medium',
        reviewer: 'auto_review',
        reviewMethod: 'model',
      },
    });
    const requestedAt = pendingCall.approval?.requestedAt;
    expect(requestedAt).toEqual(expect.any(Number));

    trace = upsertRuntimeToolApproval(trace, {
      approvalId: 'tool-approval-tool-web-search',
      toolCallId: 'tool-web-search',
      toolName: 'web_search',
      status: 'approved',
      answer: 'Approved once',
      reviewMethod: 'model',
    });

    const approvedCall = trace.blocks[0].toolCalls[0];
    expect(approvedCall.status).toBe('pending');
    expect(approvedCall.executionStartedAt).toBeUndefined();
    expect(approvedCall.approval).toMatchObject({
      status: 'approved',
      requestedAt,
      answer: 'Approved once',
      reviewMethod: 'model',
    });
    expect(approvedCall.approval?.resolvedAt).toEqual(expect.any(Number));
  });

  it('preserves host review failures through stored work trace without deriving them from reason text', () => {
    const trace = upsertRuntimeToolApproval(undefined, {
      approvalId: 'auto-review-timeout',
      toolCallId: 'timeout',
      toolName: 'shell',
      status: 'rejected',
      reviewer: 'auto_review',
      reviewMethod: 'model',
      errorCode: 'PERMISSION_REVIEW_TIMEOUT',
      answer: 'No verdict within 30 seconds.',
    });
    const stored = sanitizeStoredWorkTrace(JSON.parse(JSON.stringify(trace)));
    expect(stored?.blocks[0].toolCalls[0].approval).toMatchObject({
      status: 'rejected',
      reviewMethod: 'model',
      errorCode: 'PERMISSION_REVIEW_TIMEOUT',
    });
    const historical = upsertRuntimeToolApproval(undefined, {
      approvalId: 'auto-review-old',
      toolCallId: 'old',
      toolName: 'shell',
      status: 'rejected',
      reviewer: 'auto_review',
      reason: 'PERMISSION_REVIEW_TIMEOUT',
      reviewMethod: 'invented',
    });
    expect(historical.blocks[0].toolCalls[0].approval?.reviewMethod).toBeUndefined();
    expect(historical.blocks[0].toolCalls[0].approval?.errorCode).toBeUndefined();
  });

  it('marks rejected tool approval as the same tool row error', () => {
    const trace = upsertRuntimeToolApproval(undefined, {
      approvalId: 'tool-approval-tool-web-fetch',
      toolCallId: 'tool-web-fetch',
      toolName: 'web_fetch',
      status: 'rejected',
      reason: 'Network tool "web_fetch" requires approval in the current permission mode.',
      answer: 'User denied',
    });

    expect(trace.blocks).toHaveLength(1);
    expect(trace.blocks.some((block) => block.kind === 'approval')).toBe(false);
    expect(trace.blocks[0].toolCalls[0]).toMatchObject({
      id: 'tool-web-fetch',
      toolName: 'web_fetch',
      status: 'error',
      error: 'User denied',
      approval: { status: 'rejected', answer: 'User denied' },
    });
  });

  it('cancels pending tool approvals when the work trace is stopped', () => {
    let trace = upsertRuntimeToolCall(undefined, {
      id: 'tool-shell',
      toolName: 'shell',
      status: 'running',
      startedAt: 100,
    });
    trace = upsertRuntimeToolApproval(trace, {
      approvalId: 'tool-approval-tool-shell',
      toolCallId: 'tool-shell',
      toolName: 'shell',
      status: 'pending',
      reason: 'Run command?',
    });

    const stopped = finalizeTrace(trace, 'stopped', '请求已停止');

    expect(stopped.status).toBe('stopped');
    expect(stopped.blocks[0].toolCalls[0]).toMatchObject({
      status: 'skipped',
      approval: {
        status: 'cancelled',
      },
    });
    expect(stopped.blocks[0].toolCalls[0].approval?.resolvedAt).toEqual(expect.any(Number));
  });

  it('closes an unreviewed plan card when its request stops', () => {
    const trace = upsertRuntimeToolCall(undefined, {
      id: 'plan-call',
      toolName: 'plan_artifact',
      status: 'running',
      planReview: {
        planId: 'plan-1',
        revision: 1,
        uri: 'session://plans/plan.md',
        hash: 'a'.repeat(64),
        title: 'Plan',
        summary: [],
        sections: [],
        status: 'awaiting',
        handoffOptions: [{ label: 'Execute with General', agent: 'general' }],
      },
    });

    const stopped = finalizeTrace(trace, 'stopped', '请求已停止');
    expect(stopped.blocks[0].toolCalls[0]).toMatchObject({
      status: 'cancelled',
      planReview: { status: 'cancelled' },
    });
  });

  it('settles visible thinking when a plan enters human review', () => {
    const trace = upsertLoopThinkingItem(
      undefined,
      'runtime-loop-1',
      { protocol: 'test', providerBlockKey: 'thinking:0', contentIndex: 0 },
      { text: 'Preparing the plan', kind: 'summary', source: 'openai-responses-summary', visibility: 'summary' },
      'streaming',
    );
    const paused = applyPlanReviewRequested({
      payload: {
        toolCallId: 'plan-call',
        planReview: {
          planId: 'plan-1',
          revision: 1,
          uri: 'session://plans/plan.md',
          hash: 'a'.repeat(64),
          title: 'Plan',
          summary: [],
          sections: [],
          status: 'awaiting',
          handoffOptions: [{ label: 'Execute with General', agent: 'general' }],
        },
      },
      workTrace: trace,
    });
    expect(paused?.blocks.find((block) => block.id === 'runtime-loop-1')?.items?.[0]?.status).toBe('complete');
    expect(paused?.blocks.flatMap((block) => block.toolCalls).find((call) => call.id === 'plan-call')).toMatchObject({
      status: 'running',
      planReview: { status: 'awaiting' },
    });
  });

  it('closes a streaming Thinking block when persistence fails', () => {
    const trace = upsertLoopThinkingItem(
      undefined,
      'llm-turn-1',
      { protocol: 'test', providerBlockKey: 'thinking:0', contentIndex: 0 },
      { text: 'Working', kind: 'raw', source: 'unknown', visibility: 'raw-collapsed' },
      'streaming',
    );
    const failed = finalizeTrace(trace, 'error', '会话状态保存失败');
    expect(failed).toMatchObject({ status: 'error', summary: '会话状态保存失败' });
    expect(failed.blocks[0]).toMatchObject({ status: 'error', items: [{ kind: 'thinking', status: 'complete' }] });
  });

  it('does not terminalize TaskRegistry lifecycle blocks when a turn completes', () => {
    const trace = upsertWorkBlock(undefined, 'task-1', {
      kind: 'command',
      title: 'Wait for QA',
      stage: 'task',
      status: 'pending',
      toolCalls: [],
    });

    const completed = finalizeTrace(trace, 'complete', 'Reply completed');

    expect(completed.blocks[0]).toMatchObject({
      id: 'task-1',
      stage: 'task',
      status: 'pending',
    });
    expect(completed.blocks[0].completedAt).toBeUndefined();
  });

  it('marks an unexecuted tool call as skipped when a run otherwise completes', () => {
    const trace = upsertRuntimeToolCall(undefined, {
      id: 'tool-pending',
      toolName: 'task_list',
      status: 'pending',
      startedAt: 100,
    });

    const completed = finalizeTrace(trace, 'complete', 'Reply completed');

    expect(completed.blocks[0].toolCalls[0]).toMatchObject({
      status: 'skipped',
      resultPreview: 'Run completed before this tool call executed.',
    });
  });

  it('skips queued tools and cancels started calls on stop', () => {
    let trace = upsertRuntimeToolCall(undefined, {
      id: 'tool-running',
      toolName: 'shell',
      status: 'running',
      startedAt: 100,
    });
    trace = upsertRuntimeToolCall(trace, {
      id: 'tool-queued',
      toolName: 'shell',
      status: 'pending',
    });

    const stopped = finalizeTrace(trace, 'stopped', '请求已停止', 200);
    const calls = stopped.blocks.flatMap((block) => block.toolCalls);

    expect(calls.find((call) => call.id === 'tool-running')).toMatchObject({
      status: 'cancelled',
      completedAt: 200,
      error: undefined,
    });
    expect(calls.find((call) => call.id === 'tool-queued')).toMatchObject({
      status: 'skipped',
      completedAt: 200,
      resultPreview: undefined,
    });
  });

  it('does not regress a completed tool call when approval resolution arrives late', () => {
    let trace = upsertRuntimeToolCall(undefined, {
      id: 'tool-web-search',
      toolName: 'web_search',
      status: 'complete',
      completedAt: 200,
      resultPreview: JSON.stringify({ ok: true }),
    });

    trace = upsertRuntimeToolApproval(trace, {
      approvalId: 'tool-approval-tool-web-search',
      toolCallId: 'tool-web-search',
      toolName: 'web_search',
      status: 'approved',
      answer: 'Approved once',
    });

    expect(trace.blocks[0].toolCalls[0]).toMatchObject({
      status: 'complete',
      completedAt: 200,
      approval: { status: 'approved', answer: 'Approved once' },
    });
  });

  it('updates a tool call by id instead of duplicating it when the active loop advances', () => {
    let trace = upsertRuntimeToolCall(
      undefined,
      {
        id: 'tool-read-file',
        toolName: 'read_file',
        status: 'pending',
        argsPreview: JSON.stringify({ path: 'package.json' }),
        startedAt: 100,
      },
      { loopId: 'runtime-loop-1' },
    );

    trace = upsertRuntimeToolCall(
      trace,
      {
        id: 'tool-read-file',
        toolName: 'read_file',
        status: 'complete',
        resultPreview: JSON.stringify({ ok: true, lines: 20 }),
        completedAt: 200,
      },
      { loopId: 'runtime-loop-2' },
    );

    expect(trace.blocks).toHaveLength(1);
    expect(trace.blocks[0]).toMatchObject({ id: 'runtime-loop-1', status: 'complete' });
    expect(trace.blocks[0].toolCalls).toEqual([
      expect.objectContaining({
        id: 'tool-read-file',
        status: 'complete',
        resultPreview: JSON.stringify({ ok: true, lines: 20 }),
        completedAt: 200,
      }),
    ]);
  });

  it('keeps each task event in sequence when later work blocks are inserted', () => {
    let trace = upsertWorkBlock(undefined, 'task-snapshot-created', {
      kind: 'task_snapshot',
      title: '0 of 1 completed',
      stage: 'task',
      status: 'complete',
      taskSnapshot: {
        completed: 0,
        total: 1,
        items: [{ taskId: 'task-a', title: 'One', status: 'pending', order: 0, number: 1 }],
      },
      toolCalls: [],
    });
    trace = upsertWorkBlock(trace, 'loop-shell', {
      kind: 'llm_turn',
      title: 'LLM turn',
      status: 'complete',
      toolCalls: [],
    });
    trace = upsertWorkBlock(trace, 'task-snapshot-updated', {
      kind: 'task_snapshot',
      title: '1 of 1 completed',
      stage: 'task',
      status: 'complete',
      taskSnapshot: {
        completed: 1,
        total: 1,
        items: [{ taskId: 'task-a', title: 'One', status: 'completed', order: 0, number: 1 }],
      },
      toolCalls: [],
    });

    expect(trace.blocks.map((block) => block.id)).toEqual([
      'task-snapshot-created',
      'loop-shell',
      'task-snapshot-updated',
    ]);
    expect(trace.blocks[0]?.taskSnapshot).toMatchObject({ completed: 0, total: 1 });
    expect(trace.blocks[2]?.taskSnapshot).toMatchObject({ completed: 1, total: 1 });
  });
});
