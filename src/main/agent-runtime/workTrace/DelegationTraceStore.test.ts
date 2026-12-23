import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { flushLatestWrites } from '../../runtime/atomicFile';
import { delegationTraceStore } from './DelegationTraceStore';
import type { AgentEventOf, AgentEventPayloadMap, AgentEventType } from '@shared/types/agentRuntime';

const fixture = vi.hoisted(() => ({ root: '', publish: vi.fn() }));
vi.mock('../../sessions/store/sessionStores', () => ({
  sessionRecordStore: {
    findSessionLocation: (id: string) => (id === 'owner' ? { project: {}, sessionPath: fixture.root } : null),
  },
}));
vi.mock('../orchestration/WorkflowProjectionPublisher', () => ({
  workflowProjectionPublisher: { publish: fixture.publish },
}));
vi.mock('../../runtime/RuntimeLogService', () => ({ runtimeLogService: { log: vi.fn() } }));

/** One turn of the event loop: a burst of child events persists once the burst is handled. */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(async () => {
  await flushLatestWrites();
  if (fixture.root) fs.rmSync(fixture.root, { recursive: true, force: true });
  fixture.root = '';
  fixture.publish.mockClear();
});

const event = <T extends AgentEventType>(
  type: T,
  payload: AgentEventPayloadMap[T],
  timestamp: number,
): AgentEventOf<T> => ({
  id: `event-${timestamp}`,
  type,
  timestamp,
  payload,
});

it('batches child text without combining distinct provider output items', async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-delegation-trace-'));
  const identity = 'child\u0000\u0000';
  delegationTraceStore.start('owner', {
    parentToolCallId: 'items',
    task: 'Inspect',
    profile: 'general',
    mode: 'wait',
    childSessionId: 'child',
    invocation: '{}',
    status: 'running',
    startedAt: 1,
  });
  const ref = (index: number) => ({ protocol: 'test', providerBlockKey: `text:${index}`, contentIndex: index });
  delegationTraceStore.event(
    'owner',
    'items',
    identity,
    event('assistant.delta', { text: 'First', providerOutputRef: ref(0) }, 2),
  );
  delegationTraceStore.event(
    'owner',
    'items',
    identity,
    event('assistant.delta', { text: ' item', providerOutputRef: ref(0) }, 3),
  );
  delegationTraceStore.event(
    'owner',
    'items',
    identity,
    event('assistant.delta', { text: 'Second', providerOutputRef: ref(1) }, 4),
  );
  delegationTraceStore.event(
    'owner',
    'items',
    identity,
    event('assistant.text_end', { text: 'Second', providerOutputRef: ref(1) }, 5),
  );
  await nextTurn();
  const page = await delegationTraceStore.read('owner', 'items', 0, 40);
  expect(page.steps[0].block.items?.map((item) => item.kind === 'text' && item.text)).toEqual(['First item', 'Second']);
  delegationTraceStore.finish('owner', 'items', identity, 'complete', 'Done');
});

it('stores a single owned child process with revision updates and separate final and parent receipt', async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-delegation-trace-'));
  const id = 'child\u0000execution\u00001';
  delegationTraceStore.start('owner', {
    parentToolCallId: 'parent-call',
    task: 'Inspect config',
    profile: 'general',
    mode: 'background',
    executionId: 'execution',
    generation: 1,
    taskId: 'task',
    childSessionId: 'child',
    invocation: JSON.stringify({ task: 'Inspect config', apiKey: 'sk-1234567890123456' }),
    status: 'running',
    startedAt: 1,
  });
  delegationTraceStore.updateTask(
    'owner',
    'parent-call',
    id,
    {
      capsule: {
        goal: 'Inspect',
        task: 'Inspect actual config',
        scope: 'Read only',
        acceptedFacts: [],
        hypotheses: [],
        challengeRefs: [],
        negativePaths: [],
        inputArtifactRefs: [],
        outputRequirements: 'Return findings',
        stopConditions: [],
        requiredSkillIds: [],
        budget: { maxToolCalls: 4, maxWallTimeMs: 60000 },
      },
      completionRequirements: [],
    },
    'Exact sent prompt',
  );
  delegationTraceStore.event(
    'owner',
    'parent-call',
    id,
    event(
      'assistant.thinking_delta',
      {
        text: 'Check config',
        providerOutputRef: { protocol: 'test', providerBlockKey: 'thinking:0', contentIndex: 0 },
      },
      2,
    ),
  );
  delegationTraceStore.event(
    'owner',
    'parent-call',
    id,
    event(
      'tool.started',
      {
        toolCallId: 'read',
        toolName: 'read_file',
        args: { path: 'config', password: 'private' },
      },
      3,
    ),
  );
  delegationTraceStore.event(
    'owner',
    'parent-call',
    'stale',
    event(
      'diagnostic',
      {
        code: 'IGNORED',
        severity: 'error',
        message: 'stale',
      },
      4,
    ),
  );
  delegationTraceStore.event(
    'owner',
    'parent-call',
    id,
    event(
      'tool.completed',
      {
        toolCallId: 'read',
        toolName: 'read_file',
        result: { ok: true, data: { content: 'done', password: 'private' }, duration_ms: 1 },
      },
      5,
    ),
  );
  delegationTraceStore.event(
    'owner',
    'parent-call',
    id,
    event(
      'assistant.completed',
      {
        text: 'Inspected the configuration.',
        stopReason: 'end_turn',
      },
      6,
    ),
  );
  const longFinal = `Final reply\n\n${'x'.repeat(12_000)}`;
  delegationTraceStore.finish('owner', 'parent-call', id, 'complete', longFinal);
  delegationTraceStore.setParentReceipt('owner', 'parent-call', { ok: true, data: { text: 'Parent receipt' } });

  const collapsed = await delegationTraceStore.read('owner', 'parent-call', 0, 0);
  expect(collapsed.header).toMatchObject({ status: 'complete', total: 1, finalAvailable: true });
  expect(collapsed.steps).toEqual([]);
  expect(collapsed.header?.finalPreview).toBe('Final reply');
  expect(collapsed.header?.task).toBe('Inspect actual config');
  const identity = { childSessionId: 'child', executionId: 'execution', generation: 1 };
  const content = (kind: 'final' | 'parent_receipt' | 'task' | 'invocation') =>
    delegationTraceStore.readContent('owner', 'parent-call', identity, kind, 0).then((page) => page.text);
  expect(await content('final')).toBe(longFinal);
  expect(await content('parent_receipt')).toContain('Parent receipt');
  expect(await content('task')).toContain('Return findings');
  expect(await content('invocation')).not.toContain('sk-1234567890123456');
  expect(
    (await delegationTraceStore.readContent('owner', 'parent-call', identity, 'tool_receipt', 0, 'read')).text,
  ).toContain('done');
  const first = await delegationTraceStore.read('owner', 'parent-call', 0, 1);
  expect(first.steps[0]?.block.toolCalls[0]?.argsPreview).not.toContain('private');
  expect(first.steps[0]?.block.toolCalls[0]?.status).toBe('complete');
  const update = await delegationTraceStore.read('owner', 'parent-call', 0, 40, first.steps[0]!.revision - 1);
  expect(update.steps).toHaveLength(1);
  await expect(
    delegationTraceStore.readContent('owner', 'parent-call', identity, 'tool_receipt', 0, 'unknown'),
  ).rejects.toThrow(/DENIED/);
  await expect(
    delegationTraceStore.readContent('owner', 'parent-call', { ...identity, generation: 2 }, 'final', 0),
  ).rejects.toThrow(/DENIED/);
  expect((await delegationTraceStore.read('other', 'parent-call', 0, 0)).header).toBeNull();
  expect(fixture.publish).toHaveBeenLastCalledWith(
    'conversation:delegationChanged',
    expect.objectContaining({
      sessionId: 'owner',
      parentToolCallId: 'parent-call',
      revision: collapsed.header?.revision,
      header: expect.objectContaining({ parentReceiptAvailable: true, revision: collapsed.header?.revision }),
    }),
  );
});

it('keeps Task Execution status separate from the child final and rejects stale execution updates', async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-delegation-trace-'));
  const childIdentity = 'child\u0000execution\u00003';
  delegationTraceStore.start('owner', {
    parentToolCallId: 'execution-status',
    task: 'Inspect',
    profile: 'general',
    mode: 'background',
    executionId: 'execution',
    generation: 3,
    taskId: 'task',
    childSessionId: 'child',
    invocation: '{}',
    status: 'running',
    startedAt: Date.now(),
  });
  delegationTraceStore.setExecutionStatus('owner', 'execution-status', childIdentity, 'waiting');
  expect((await delegationTraceStore.read('owner', 'execution-status', 0, 0)).header?.executionStatus).toBe('waiting');
  delegationTraceStore.finish('owner', 'execution-status', childIdentity, 'complete', 'Child final');
  expect((await delegationTraceStore.read('owner', 'execution-status', 0, 0)).header).toMatchObject({
    status: 'complete',
    executionStatus: 'waiting',
  });
  delegationTraceStore.setExecutionStatus('owner', 'execution-status', 'child\u0000execution\u00002', 'completed');
  expect((await delegationTraceStore.read('owner', 'execution-status', 0, 0)).header?.executionStatus).toBe('waiting');
  delegationTraceStore.setExecutionStatus('owner', 'execution-status', childIdentity, 'partial');
  expect((await delegationTraceStore.read('owner', 'execution-status', 0, 0)).header).toMatchObject({
    status: 'complete',
    executionStatus: 'partial',
    finalPreview: 'Child final',
  });
  delegationTraceStore.setExecutionStatus('owner', 'execution-status', childIdentity, 'running');
  expect((await delegationTraceStore.read('owner', 'execution-status', 0, 0)).header?.executionStatus).toBe('partial');
});

it('exposes a stored failed tool receipt even when the trace preview stops inside JSON', async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-delegation-trace-'));
  const childIdentity = 'child\u0000\u0000';
  const parentToolCallId = 'failed-tool';
  delegationTraceStore.start('owner', {
    parentToolCallId,
    task: 'Read the result',
    profile: 'general',
    mode: 'wait',
    childSessionId: 'child',
    invocation: '{}',
    status: 'running',
    startedAt: 1,
  });
  const detail = `${'x'.repeat(16_000)} End of the retained receipt.`;
  delegationTraceStore.event(
    'owner',
    parentToolCallId,
    childIdentity,
    event(
      'tool.completed',
      {
        toolCallId: 'failed',
        toolName: 'read_file',
        result: {
          ok: false,
          duration_ms: 1,
          error: { code: 'READ_FAILED', message: 'Read failed', category: 'runtime', details: { detail } },
        },
      },
      2,
    ),
  );
  delegationTraceStore.event(
    'owner',
    parentToolCallId,
    childIdentity,
    event(
      'tool.denied',
      {
        toolCallId: 'denied',
        toolName: 'read_file',
        reason: 'User denied the call',
      },
      3,
    ),
  );
  await nextTurn();
  const readCalls = async () =>
    (await delegationTraceStore.read('owner', parentToolCallId, 0, 10)).steps.flatMap((step) => step.block.toolCalls);
  const activeCalls = await readCalls();
  const failed = activeCalls.find((call) => call.id === 'failed');
  expect(failed).toMatchObject({ status: 'error', delegatedReceiptAvailable: true });
  expect(() => JSON.parse(failed!.resultPreview!)).toThrow();
  expect(activeCalls.find((call) => call.id === 'denied')).not.toHaveProperty('delegatedReceiptAvailable');

  delegationTraceStore.finish('owner', parentToolCallId, childIdentity, 'complete', 'Reported the failure');
  expect((await readCalls()).find((call) => call.id === 'failed')).toHaveProperty('delegatedReceiptAvailable', true);
  const receipt = await delegationTraceStore.readContent(
    'owner',
    parentToolCallId,
    { childSessionId: 'child' },
    'tool_receipt',
    0,
    'failed',
  );
  expect(receipt.text).toContain(detail);
});

it('reads long Unicode final replies in bounded UTF-8 chunks without losing characters', async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-delegation-trace-'));
  const childIdentity = 'child\u0000\u0000';
  delegationTraceStore.start('owner', {
    parentToolCallId: 'unicode',
    task: 'Reply',
    profile: 'general',
    mode: 'wait',
    childSessionId: 'child',
    invocation: '{}',
    status: 'running',
    startedAt: 1,
  });
  const final = `答复：${'配置已读取。'.repeat(9000)}`;
  delegationTraceStore.finish('owner', 'unicode', childIdentity, 'complete', final);
  let offset: number | null = 0;
  let collected = '';
  while (offset !== null) {
    const page = await delegationTraceStore.readContent(
      'owner',
      'unicode',
      { childSessionId: 'child' },
      'final',
      offset,
    );
    expect(Buffer.byteLength(page.text, 'utf8')).toBeLessThanOrEqual(32_000);
    collected += page.text;
    offset = page.nextOffset;
  }
  expect(collected).toBe(final);
});

it('marks unfinished records interrupted after restart', async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-delegation-trace-'));
  delegationTraceStore.start('owner', {
    parentToolCallId: 'unfinished',
    task: 'Inspect',
    profile: 'general',
    mode: 'wait',
    childSessionId: 'child',
    invocation: '{}',
    status: 'running',
    startedAt: 1,
  });
  delegationTraceStore.event(
    'owner',
    'unfinished',
    'child\u0000\u0000',
    event(
      'assistant.thinking_delta',
      {
        text: 'Visible work',
        providerOutputRef: { protocol: 'test', providerBlockKey: 'thinking:0', contentIndex: 0 },
      },
      2,
    ),
  );
  delegationTraceStore.event(
    'owner',
    'unfinished',
    'child\u0000\u0000',
    event('tool.started', { toolCallId: 'running', toolName: 'read_file', args: {} }, 3),
  );
  await nextTurn();
  await flushLatestWrites();
  // No active producer exists after a restart; a persisted running record is interrupted.
  vi.resetModules();
  const restarted = (await import('./DelegationTraceStore')).delegationTraceStore;
  const interrupted = (await restarted.read('owner', 'unfinished', 0, 0)).header;
  expect(interrupted?.status).toBe('interrupted');
  expect(interrupted?.completedAt).toBe(interrupted?.updatedAt);
  const recovered = await restarted.read('owner', 'unfinished', 0, 40);
  expect(recovered.steps.length).toBeGreaterThan(0);
  for (const { block } of recovered.steps) {
    expect(block.items?.every((item) => item.status === 'complete')).toBe(true);
    expect(block.status).toBe('error');
    expect(block.completedAt).toBe(interrupted?.completedAt);
    expect(block.toolCalls[0]).toMatchObject({ status: 'error', completedAt: interrupted?.completedAt });
  }
  expect((await delegationTraceStore.read('owner', 'missing', 0, 0)).error).toBe('DELEGATION_TRACE_UNAVAILABLE');
});

it('keeps execution failure separate from final reply and rejects cross-execution content', async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-delegation-trace-'));
  const identity = 'child\u0000run\u00002';
  delegationTraceStore.start('owner', {
    parentToolCallId: 'failed',
    task: 'Read config',
    profile: 'general',
    mode: 'wait',
    childSessionId: 'child',
    executionId: 'run',
    generation: 2,
    invocation: '{}',
    status: 'running',
    startedAt: Date.now(),
  });
  delegationTraceStore.finish('owner', 'failed', identity, 'failed', 'Provider failed', 'MODEL_UNAVAILABLE');
  const header = (await delegationTraceStore.read('owner', 'failed', 0, 0)).header;
  expect(header).toMatchObject({ status: 'failed', error: 'Provider failed', configurationError: 'MODEL_UNAVAILABLE' });
  expect(header?.finalAvailable).toBeUndefined();
  await expect(
    delegationTraceStore.readContent(
      'owner',
      'failed',
      { childSessionId: 'child', executionId: 'run', generation: 2 },
      'final',
      0,
    ),
  ).rejects.toThrow(/UNAVAILABLE/);
  await expect(
    delegationTraceStore.readContent(
      'owner',
      'failed',
      { childSessionId: 'child', executionId: 'different', generation: 2 },
      'task',
      0,
    ),
  ).rejects.toThrow(/DENIED/);
});

it.each(['complete', 'failed', 'cancelled'] as const)(
  'settles every owned step before publishing %s and rejects late events',
  async (status) => {
    fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-delegation-terminal-'));
    const call = `terminal-${status}`;
    const identity = 'child\u0000\u0000';
    delegationTraceStore.start('owner', {
      parentToolCallId: call,
      task: 'Inspect',
      profile: 'general',
      mode: 'wait',
      childSessionId: 'child',
      invocation: '{}',
      status: 'running',
      startedAt: 1,
    });
    delegationTraceStore.event(
      'owner',
      call,
      identity,
      event(
        'assistant.thinking_delta',
        {
          text: 'Visible thought',
          providerOutputRef: { protocol: 'test', providerBlockKey: 'thinking:0', contentIndex: 0 },
        },
        2,
      ),
    );
    delegationTraceStore.event(
      'owner',
      call,
      identity,
      event(
        'tool.requested',
        {
          toolCall: { id: 'pending', name: 'turn_complete', arguments: {} },
          providerOutputRef: { protocol: 'test', providerBlockKey: 'tool:1', contentIndex: 1 },
        },
        3,
      ),
    );
    delegationTraceStore.event(
      'owner',
      call,
      identity,
      event('tool.started', { toolCallId: 'started', toolName: 'read_file', args: {} }, 4),
    );
    const before = (await delegationTraceStore.read('owner', call, 0, 0)).revision;
    delegationTraceStore.finish('owner', call, identity, status, 'Ended');
    const page = await delegationTraceStore.read('owner', call, 0, 40, before);
    expect(page.steps.length).toBeGreaterThan(0);
    for (const { block } of page.steps) {
      expect(['running', 'pending']).not.toContain(block.status);
      expect(block.items?.every((item) => item.status === 'complete')).toBe(true);
      expect(block.completedAt).toBe(page.header?.completedAt);
      expect(block.toolCalls.find((tool) => tool.id === 'started')).toMatchObject({
        status: status === 'cancelled' ? 'cancelled' : 'error',
        completedAt: page.header?.completedAt,
      });
      expect(block.toolCalls.find((tool) => tool.id === 'pending')?.status).toBe('skipped');
    }
    delegationTraceStore.event(
      'owner',
      call,
      identity,
      event(
        'assistant.thinking_delta',
        { text: 'Late', providerOutputRef: { protocol: 'test', providerBlockKey: 'thinking:1', contentIndex: 1 } },
        9,
      ),
    );
    await nextTurn();
    expect(await delegationTraceStore.read('owner', call, 0, 40)).toEqual({ ...page, nextCursor: null });
  },
);

it('does not offer an empty final body or misreport a resource limit', async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-delegation-empty-'));
  delegationTraceStore.start('owner', {
    parentToolCallId: 'empty',
    task: 'Inspect',
    profile: 'general',
    mode: 'wait',
    childSessionId: 'child',
    invocation: '{}',
    status: 'running',
    startedAt: 1,
  });
  delegationTraceStore.finish('owner', 'empty', 'child\u0000\u0000', 'complete', '  ');
  const header = (await delegationTraceStore.read('owner', 'empty', 0, 0)).header;
  expect(header?.finalAvailable).toBe(false);
  expect(header?.finalUnavailableReason).toBeUndefined();
});

it('refuses a head that still carries a format version instead of reading it as current', async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-delegation-trace-'));
  delegationTraceStore.start('owner', {
    parentToolCallId: 'versioned',
    task: 'Inspect',
    profile: 'general',
    mode: 'wait',
    childSessionId: 'child',
    invocation: '{}',
    status: 'running',
    startedAt: 1,
  });
  delegationTraceStore.finish('owner', 'versioned', 'child\u0000\u0000', 'complete', 'Done');
  await flushLatestWrites();
  const directory = path.join(fixture.root, 'delegations');
  const head = path.join(
    directory,
    fs.readdirSync(directory).find((name) => name.endsWith('.head.json'))!,
  );
  fs.writeFileSync(head, JSON.stringify({ ...JSON.parse(fs.readFileSync(head, 'utf8')), recordVersion: 2 }));
  expect(() =>
    delegationTraceStore.start('owner', {
      parentToolCallId: 'versioned',
      task: 'Inspect',
      profile: 'general',
      mode: 'wait',
      childSessionId: 'child',
      invocation: '{}',
      status: 'running',
      startedAt: 1,
    }),
  ).toThrow(expect.objectContaining({ code: 'STORAGE_CORRUPT' }));
});

it('lists the profiles of delegations that ended, however they ended, and not those still running', async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-delegation-ended-'));
  const begin = (callId: string, profile: string) =>
    delegationTraceStore.start('owner', {
      parentToolCallId: callId,
      task: `${profile} work`,
      profile,
      mode: 'wait',
      childSessionId: `${callId}-child`,
      invocation: '{}',
      status: 'running',
      startedAt: 1,
    });
  expect(delegationTraceStore.endedDelegationProfiles('owner')).toEqual(new Set());
  begin('researcher-call', 'researcher');
  begin('executor-call', 'executor');
  expect(delegationTraceStore.endedDelegationProfiles('owner')).toEqual(new Set());
  delegationTraceStore.finish(
    'owner',
    'researcher-call',
    'researcher-call-child\u0000\u0000',
    'failed',
    'search failed',
  );
  await flushLatestWrites();
  expect(delegationTraceStore.endedDelegationProfiles('owner')).toEqual(new Set(['researcher']));
  expect(delegationTraceStore.endedDelegationProfiles('missing')).toEqual(new Set());
});
